// The published module must match the generated source byte-for-byte. No imports,
// dynamic expressions, regular expressions, callbacks or unbounded replacement growth.
const header = 'export default function transform(text) {\n  if (!text.trim()) throw new RangeError("empty input");\n  return text';
const footer = ';\n}\n';
const methods = ["trim", "trimStart", "trimEnd", "toLowerCase", "toUpperCase", "normalize"];
const operation = /\.(?:([a-zA-Z]+)\(\)|replaceAll\("([a-zA-Z0-9 ._:/-]{1,32})", "([a-zA-Z0-9 ._:/-]{0,32})"\))/gy;

export function scriptSource(path: string, source: string): string | undefined {
  if (!/^scripts\/[a-z0-9][a-z0-9-]{0,47}\.mjs$/.test(path) || !source.startsWith(header)) return;
  let generated = header;
  for (let i = 0; i < 12; i++) {
    operation.lastIndex = generated.length;
    const match = operation.exec(source);
    if (!match) return;
    const [, name, from, to] = match;
    if (name && methods.includes(name)) generated += `.${name}()`;
    else if (from && to !== undefined && to.length <= from.length) generated += `.replaceAll(${JSON.stringify(from)}, ${JSON.stringify(to)})`;
    else return;
    if (generated + footer === source) return generated + footer;
  }
}

export interface ScriptCase { path: string; input: string; expected: string }

export async function runScriptCase(files: Record<string, string>, sample: ScriptCase): Promise<boolean | null> {
  const source = scriptSource(sample.path, files[sample.path] ?? "");
  if (!source) return null;
  const module = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
  if (module.default(sample.input) !== sample.expected) return false;
  try {
    module.default(" \t");
    return false;
  } catch (error) {
    return error instanceof RangeError && error.message === "empty input";
  }
}
