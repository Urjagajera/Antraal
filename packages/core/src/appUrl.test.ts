import { describe, expect, it } from 'vitest';
import { appUrlFor } from './appUrl';

describe('appUrlFor', () => {
  it('leaves out default ports and normalises the path', () => {
    expect(appUrlFor({ appScheme: 'http', appPort: 80, appPath: '/' }, 'ec2-13-0-0-1.compute.amazonaws.com')).toBe('http://ec2-13-0-0-1.compute.amazonaws.com/');
    expect(appUrlFor({ appScheme: 'https', appPort: 443, appPath: 'app' }, 'x.test')).toBe('https://x.test/app');
    expect(appUrlFor({ appScheme: 'http', appPort: 3000, appPath: '/notes' }, '13.0.0.1')).toBe('http://13.0.0.1:3000/notes');
  });
});
