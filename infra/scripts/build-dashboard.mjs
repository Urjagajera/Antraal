// Builds packages/web against the deployed AntraalCore stack.
// Reads infra/cdk-outputs.json, written by `npm run deploy:core -w @antraal/infra`.
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const outputsFile = fileURLToPath(new URL('../cdk-outputs.json', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

if (!existsSync(outputsFile)) {
  console.error(`Missing ${outputsFile}. Deploy the core stack first: npm run deploy:core -w @antraal/infra`);
  process.exit(1);
}
const outputs = JSON.parse(readFileSync(outputsFile, 'utf8'))['AntraalCore'] ?? {};
const missing = ['ApiUrl', 'UserPoolId', 'UserPoolClientId'].filter((k) => !outputs[k]);
if (missing.length) {
  console.error(`cdk-outputs.json has no ${missing.join(', ')} for AntraalCore. Redeploy the core stack.`);
  process.exit(1);
}

const env = {
  ...process.env,
  VITE_API_URL: outputs.ApiUrl,
  VITE_COGNITO_USER_POOL_ID: outputs.UserPoolId,
  VITE_COGNITO_CLIENT_ID: outputs.UserPoolClientId,
};
console.log(`Building the dashboard for ${outputs.ApiUrl}`);
const result = spawnSync('npm', ['run', 'build:web'], {
  cwd: repoRoot,
  env,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
process.exit(result.status ?? 1);
