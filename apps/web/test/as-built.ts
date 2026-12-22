// Import this before a module of src/ whose own imports leave out `.ts`, which Vite resolves and Node doesn't:
// Node then finds them too. Load the module with `await import(…)`, since static imports are resolved first.
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith(".") || /\.\w+$/.test(specifier))
      return next(specifier, context);
    try {
      return next(specifier + ".ts", context);
    } catch {
      return next(specifier, context);
    }
  },
});
