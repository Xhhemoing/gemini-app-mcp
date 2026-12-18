import { readFile } from "node:fs/promises";

// vm.runInContext accepts classic scripts. Keep each parser's private helpers
// scoped and expose only the named imports requested by the MV3 worker.
export async function readWorkerSource(): Promise<string> {
  let source = await readFile("extension/background.js", "utf8");
  for (const [line, names, file] of source.matchAll(/^import \{ ([\w, ]+) \} from "\.\/([\w-]+\.js)";/gm)) {
    const parser = await readFile("extension/" + file, "utf8");
    const body = parser.replace(/^export function /gm, "function ");
    source = source.replace(line, () =>
      "const { " + names + " } = (() => {\n" + body + "\nreturn { " + names + " };\n})();"
    );
  }
  return source;
}
