/**
 * Makes the runtime start in about half the time, and not collapse when many
 * processes start at once (ADR-0077). Node reads drizzle-orm's 179 KB
 * `package.json` again for every module of its own it loads, and for every
 * import of it in the runtime.
 *
 * It changes no answer, only how often Node works it out:
 * - a relative `.js` import between drizzle-orm's own files is the file beside
 *   the importer, an ES module (drizzle-orm is `"type": "module"`);
 * - an import of `drizzle-orm` or `drizzle-orm/...` is resolved by Node once
 *   per importing directory (and import conditions), and that answer reused.
 *
 * Everything else goes through Node's resolver. Node before 22.15 has no
 * `registerHooks`: there the runtime starts as it did, only slower.
 */
import * as nodeModule from 'node:module';

export function resolveDrizzleOnce(): void {
  const registerHooks = (nodeModule as Partial<typeof nodeModule>).registerHooks;
  if (registerHooks === undefined) return;
  /** Node's answers for imports of drizzle-orm, by specifier, importing directory and conditions. */
  const resolved = new Map<string, nodeModule.ResolveFnOutput>();
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const { parentURL } = context;
      if (parentURL === undefined) return nextResolve(specifier, context);
      if (
        specifier.startsWith('.') &&
        specifier.endsWith('.js') &&
        parentURL.includes('/node_modules/drizzle-orm/')
      ) {
        return { url: new URL(specifier, parentURL).href, format: 'module', shortCircuit: true };
      }
      if (specifier === 'drizzle-orm' || specifier.startsWith('drizzle-orm/')) {
        const key = [specifier, new URL('.', parentURL).href, ...context.conditions].join(' ');
        let answer = resolved.get(key);
        if (answer === undefined) {
          answer = { ...nextResolve(specifier, context), shortCircuit: true };
          resolved.set(key, answer);
        }
        return answer;
      }
      return nextResolve(specifier, context);
    },
  });
}
