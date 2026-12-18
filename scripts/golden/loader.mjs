// Module hooks for scripts/gen-golden.mjs: resolve the app's Vite-style
// "@/..." imports against the app checkout, and replace the app's error
// logging service (browser analytics) with a silent stub. Nothing else in
// the app's calculators is touched.
import { pathToFileURL } from 'node:url';
import { resolve as resolvePath } from 'node:path';

let appSrc = null;

export async function initialize({ app }) {
  appSrc = resolvePath(app, 'src');
}

const STUB = 'data:text/javascript,export const errorLogger = { logError() {}, logWarning() {}, logInfo() {} }; export default errorLogger;';

export async function resolve(specifier, context, next) {
  if (specifier === '@/services/errorLoggingService') return { url: STUB, shortCircuit: true };
  if (specifier.startsWith('@/')) {
    const target = resolvePath(appSrc, specifier.slice(2));
    return next(pathToFileURL(target.endsWith('.js') ? target : `${target}.js`).href, context);
  }
  return next(specifier, context);
}
