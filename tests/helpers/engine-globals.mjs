// Module-level helpers of trading-engine/index.ts that engine slices refer to by name. Tests compile slices either with
// new Function() (globals) or in vm contexts with an explicit list of globals, so both get them here.
// Keep in step with the definitions near the top of the engine (tests/infinity-v3.test.mjs checks they match).
import vm from 'node:vm';
const helpers = {
  v2Family: (v) => v === 'infinity_v2' || v === 'infinity_v3',
  v2StopDeadline: (a) => a?.infinity_rules_snapshot?.stop_required === false ? null : Number(a?.infinity_rules_snapshot?.stop_deadline_seconds),
};
Object.assign(globalThis, helpers);
if (!vm.createContext.__engineGlobals) {
  const original = vm.createContext;
  vm.createContext = Object.assign((sandbox = {}, ...rest) => original(Object.assign(sandbox, { ...helpers, ...sandbox }), ...rest), { __engineGlobals: true });
}
