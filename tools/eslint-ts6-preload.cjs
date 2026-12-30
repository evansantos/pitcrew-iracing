const Module = require("node:module");
const ts6 = require.resolve("@typescript/typescript6");
const orig = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request === "typescript") {
    return ts6;
  }
  return orig.call(this, request, parent, isMain, options);
};
