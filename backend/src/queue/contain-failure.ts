import { Logger } from '@nestjs/common';

// BullMQ publishes these events without awaiting async listeners. A failure to
// record the original failure must not become an unhandled rejection in Node.
export function ContainFailure(): MethodDecorator {
  return (target, name, descriptor: PropertyDescriptor) => {
    const listener = descriptor.value;
    descriptor.value = async function (...args: unknown[]) {
      try { return await listener.apply(this, args); }
      catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        const safeCode = typeof code === 'string' && /^P\d{4}$/.test(code) ? code : 'unavailable';
        Logger.error(`Failure listener ${target.constructor.name}.${String(name)} could not finish (${safeCode})`);
      }
    };
  };
}
