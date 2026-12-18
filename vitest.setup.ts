import { afterEach } from 'vitest';

// The CDK template tests block the thread for seconds each. Without a pause between tests the
// worker never reads Vitest's replies, and the run ends with 'Timeout calling "onTaskUpdate"'.
afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));
