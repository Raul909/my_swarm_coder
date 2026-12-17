'use strict';

// Loaded into a test server with NODE_OPTIONS=--require: the stand-in embeddings from the start,
// so reading a folder does not first download the embedding model.

// Computed path on purpose: tsc follows literal require() calls into server/**, which is not typed yet.
const embedder = require(require('node:path').join(__dirname, '..', '..', 'server/vector/embedder'));
embedder._ready = true;
embedder.mode = 'mock';
