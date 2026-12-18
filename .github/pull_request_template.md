## Summary

## Checklist

- [ ] `npm test` passes (includes the app parity goldens in `test/parity.test.js`)
- [ ] If this ports an app calculator change: goldens regenerated with
      `TZ=UTC node scripts/gen-golden.mjs --app <cloudpocketpmo checkout>`
      and the app commit is named here
- [ ] Any new divergence from the app is listed in `test/golden/parity.js` with its reason
