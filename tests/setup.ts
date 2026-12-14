import 'fake-indexeddb/auto';

// Polyfill URL.createObjectURL / revokeObjectURL in JSDOM for download tests
if (typeof URL.createObjectURL !== 'function') {
  URL.createObjectURL = () => 'blob:mock-object-url';
}
if (typeof URL.revokeObjectURL !== 'function') {
  URL.revokeObjectURL = () => undefined;
}
