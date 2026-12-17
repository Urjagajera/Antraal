/**
 * Builds the bash user data for the guestbook instance.
 *
 * It runs on the first boot of the instance AND again on every instance Antraal relaunches
 * from the AMI on wake (new instance ID = cloud-init runs user data again). So every step is
 * idempotent: Node and node_modules are already in the AMI and are skipped, files are only
 * replaced when they changed, and the install record is never overwritten.
 */

/** Pinned Node.js build from nodejs.org, checked against SHASUMS256.txt. */
export const NODE_VERSION = 'v22.24.0';
export const NODE_SHA256_X64 = 'd97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2';

/** EC2 user data must stay under 16 KB before base64. */
export const USER_DATA_LIMIT_BYTES = 16 * 1024;

const APP_EOF = 'GUESTBOOK_APP_EOF';
const PKG_EOF = 'GUESTBOOK_PKG_EOF';
const UNIT_EOF = 'GUESTBOOK_UNIT_EOF';

export interface GuestbookUserDataProps {
  /** DynamoDB table name (may be a CDK token). */
  tableName: string;
  /** AWS region (may be a CDK token). */
  region: string;
  /** Contents of app/server.mjs. */
  serverSource: string;
  /** Contents of app/package.json. */
  packageJson: string;
  port?: number;
}

function assertHeredocSafe(content: string, delimiter: string, what: string): void {
  if (content.split('\n').some((line) => line.trim() === delimiter)) {
    throw new Error(`${what} contains a line equal to the heredoc delimiter ${delimiter}`);
  }
}

export function guestbookUserData(props: GuestbookUserDataProps): string[] {
  assertHeredocSafe(props.serverSource, APP_EOF, 'server.mjs');
  assertHeredocSafe(props.packageJson, PKG_EOF, 'package.json');
  const port = props.port ?? 80;
  const server = props.serverSource.endsWith('\n') ? props.serverSource : `${props.serverSource}\n`;
  const pkg = props.packageJson.endsWith('\n') ? props.packageJson : `${props.packageJson}\n`;

  return [
    'set -euxo pipefail',
    'export HOME=/root',
    'APP_DIR=/opt/guestbook',
    'STATE_DIR=/var/lib/guestbook',
    'CHANGED=0',
    // Replaces $1 with stdin only if the content changed, and remembers that a restart is needed.
    'install_file() { local tmp; tmp=$(mktemp); cat > "$tmp"; if cmp -s "$tmp" "$1"; then rm -f "$tmp"; else mv "$tmp" "$1"; chmod 644 "$1"; CHANGED=1; fi; }',
    '',
    '# 1. Node.js (pinned + checksum). Already in the AMI after a wake, so skipped then.',
    'if [ ! -x /opt/node/bin/node ]; then',
    `  curl -fsSL -o /tmp/node.tar.xz "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-x64.tar.xz"`,
    `  echo "${NODE_SHA256_X64}  /tmp/node.tar.xz" | sha256sum -c -`,
    '  mkdir -p /opt/node',
    '  tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1',
    '  rm -f /tmp/node.tar.xz',
    'fi',
    '',
    '# 2. App files and dependencies',
    'id guestbook >/dev/null 2>&1 || useradd --system --no-create-home --shell /sbin/nologin guestbook',
    'mkdir -p "$APP_DIR" "$STATE_DIR"',
    `install_file "$APP_DIR/server.mjs" <<'${APP_EOF}'`,
    `${server}${APP_EOF}`,
    `install_file "$APP_DIR/package.json" <<'${PKG_EOF}'`,
    `${pkg}${PKG_EOF}`,
    'if [ ! -d "$APP_DIR/node_modules/@aws-sdk/lib-dynamodb" ]; then',
    '  (cd "$APP_DIR" && PATH=/opt/node/bin:$PATH npm install --omit=dev --no-audit --no-fund)',
    '  CHANGED=1',
    'fi',
    '',
    '# 3. Install record, written once. After a wake it still names the first instance,',
    '#    which shows the disk came back from the AMI.',
    'if [ ! -f "$STATE_DIR/install.json" ]; then',
    "  TOKEN=$(curl -sf --max-time 2 -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' || true)",
    '  IID=$(curl -sf --max-time 2 -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/instance-id || echo unknown)',
    `  printf '{"instanceId":"%s","installedAt":"%s"}\\n' "$IID" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$STATE_DIR/install.json"`,
    '  chmod 644 "$STATE_DIR/install.json"',
    'fi',
    '',
    '# 4. systemd starts the app on every boot, so it comes back after a wake on its own.',
    `install_file /etc/systemd/system/guestbook.service <<'${UNIT_EOF}'`,
    '[Unit]',
    'Description=Campus Guestbook (Antraal demo app)',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'User=guestbook',
    `Environment=PORT=${port}`,
    `Environment=TABLE_NAME=${props.tableName}`,
    `Environment=AWS_REGION=${props.region}`,
    'Environment=INSTALL_FILE=/var/lib/guestbook/install.json',
    'ExecStart=/opt/node/bin/node /opt/guestbook/server.mjs',
    'Restart=always',
    'RestartSec=2',
    'AmbientCapabilities=CAP_NET_BIND_SERVICE',
    'NoNewPrivileges=true',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    UNIT_EOF,
    'systemctl daemon-reload',
    'systemctl enable guestbook.service',
    'if [ "$CHANGED" = 1 ]; then systemctl restart guestbook.service; else systemctl start guestbook.service; fi',
  ];
}
