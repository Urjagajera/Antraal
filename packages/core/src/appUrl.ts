import type { Project } from './types';

/**
 * The app's public address on a given host (decision D5: rebuilt after every wake, because
 * the public IP changes). Default ports (80 for http, 443 for https) are left out.
 * Used at project creation (current host) and by the wake workflow (new instance's DNS).
 */
export function appUrlFor(project: Pick<Project, 'appScheme' | 'appPort' | 'appPath'>, host: string): string {
  const defaultPort = project.appScheme === 'https' ? 443 : 80;
  const port = project.appPort === defaultPort ? '' : `:${project.appPort}`;
  const path = project.appPath.startsWith('/') ? project.appPath : `/${project.appPath}`;
  return `${project.appScheme}://${host}${port}${path}`;
}
