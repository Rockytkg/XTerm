import { createScriptChecker } from "./scriptDiagnostics.js";

const check = createScriptChecker(
  import.meta.glob(
    "/node_modules/typescript/lib/lib.{es*,dom*,decorators*,scripthost,webworker.importscripts}.d.ts",
    { eager: true, query: "?raw", import: "default" },
  ),
);

self.onmessage = ({ data }) => {
  self.postMessage(check(data.text, data.extension, data.scripting));
};
