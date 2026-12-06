import { StringDecoder } from "node:string_decoder";

// Pi writes the discriminator first, including in historical result entries.
export const SESSION_CUSTOM_PREFIX_BYTES = 256;

export function isSessionResultPrefix(prefix: Buffer): boolean {
  return prefix.includes('"pi-web:subagent-result"') &&
    /^\s*\{\s*"type"\s*:\s*"custom"\s*,\s*"customType"\s*:\s*"pi-web:subagent-result"/.test(prefix.toString("utf8"));
}

/** Keep the JSON entry and replace each data.result string with its text-presence marker. */
export function projectSessionResult() {
  const decoder = new StringDecoder("utf8");
  const parts: string[] = [];
  // Tokenize one chunk at a time. Escapes are tracked across reads, so text can
  // contain quotes and JSON-looking fields without affecting the projection.
  const stringRun = /[^"\\\x00-\x1f]+/y;
  const syntax = /["{}\[\],:]|[^"{}\[\],:]+/y;
  const maxKeyLength = 1 + "result".length * 6; // opening quote and fully escaped key
  let depth = 0;
  let dataObject = false;
  let previous = "";
  let key = "";
  let keyText: string | undefined;
  let inString = false;
  let dropping = false;
  let nonblank = false;
  let escape = "";
  let invalid = false;

  function consume(text: string) {
    let retainedStart = dropping ? text.length : 0;
    for (let i = 0; i < text.length;) {
      if (invalid) return;
      const c = text[i];
      if (!inString) {
        syntax.lastIndex = i;
        const token = syntax.exec(text)![0];
        if (token === '"') {
          inString = true;
          keyText = (previous === "{" || previous === ",") && (depth === 1 || (depth === 2 && dataObject)) ? '"' : undefined;
          dropping = depth === 2 && dataObject && key === "result" && previous === ":";
          if (dropping) {
            parts.push(text.slice(retainedStart, i));
            retainedStart = text.length;
            nonblank = false;
          }
        } else if (token === "{" || token === "[") {
          if (depth === 1) dataObject = token === "{" && key === "data" && previous === ":";
          depth++;
        } else if (token === "}" || token === "]") {
          if (depth === 2) dataObject = false;
          depth--;
        }
        if (token.trim()) previous = token;
        i += token.length;
        continue;
      }

      const start = i;
      if (escape) {
        escape += c;
        i++;
        if (escape[1] !== "u" || escape.length === 6) {
          const code = escape[1];
          if (code === "u") {
            const hex = escape.slice(2);
            if (!/^[0-9a-f]{4}$/i.test(hex)) invalid = true;
            else if (dropping && !nonblank && String.fromCharCode(parseInt(hex, 16)).trim()) nonblank = true;
          } else if (!'"\\/bfnrt'.includes(code)) {
            invalid = true;
          } else if (dropping && !"fnrt".includes(code)) {
            nonblank = true;
          }
          escape = "";
        }
      } else if (c === "\\") {
        escape = c;
        i++;
      } else if (c === '"') {
        i++;
        inString = false;
        if (keyText !== undefined) {
          try { key = JSON.parse(keyText + '"'); } catch { invalid = true; }
        }
        keyText = undefined;
        previous = '"';
        if (dropping) {
          parts.push(nonblank ? '"x"' : '""');
          retainedStart = i;
          dropping = false;
        }
        continue;
      } else {
        stringRun.lastIndex = i;
        const run = stringRun.exec(text)?.[0];
        if (!run) { invalid = true; return; }
        i += run.length;
        if (dropping && !nonblank && run.trim()) nonblank = true;
      }
      // Enough for either relevant key even when every letter is escaped.
      if (keyText !== undefined) {
        keyText = keyText.length + i - start <= maxKeyLength ? keyText + text.slice(start, i) : undefined;
        if (keyText === undefined) key = "";
      }
    }
    if (retainedStart < text.length) parts.push(text.slice(retainedStart));
  }

  return {
    push(chunk: Buffer) { consume(decoder.write(chunk)); },
    finish(): string {
      consume(decoder.end());
      return invalid || inString ? "" : parts.join("");
    },
  };
}
