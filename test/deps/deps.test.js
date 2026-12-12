'use strict';

// Slice S9: dependencies.

const { bug, pending } = require('../helpers/bug');

bug('V-28', 'npm audit reports no critical or high advisory in production dependencies', () => {
  pending('npm audit --omit=dev --audit-level=high must exit 0 (needs the registry; S9 runs it)');
});
