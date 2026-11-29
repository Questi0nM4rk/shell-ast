// splitEnvString — the words `env -S STR` makes of STR.
//
// env splits STR itself and runs no shell, so `;`, `>` and `|` in it are plain
// characters of a word. The rules are GNU env's (coreutils manual, "-S /
// --split-string usage in scripts"), checked against env 9.12:
//
//   white space              ends a word
//   '…'                      literal; only `\\` and `\'` are escapes inside
//   "…"                      escapes and ${NAME} apply inside
//   \_                       a word break outside quotes, a space inside "…"
//   \f \n \r \t \v           that control character
//   \# \$ \" \' \\           that character
//   \c                       drop the rest of STR (an error inside "…")
//   #                        at the start of a word: a comment to the end
//   ${NAME}                  the variable's value, not split again
//
// Each word comes back as shell text that a shell reads as that one word:
// literal runs in single quotes, `${NAME}` as `"${NAME}"`. Anything env itself
// rejects (another escape, a bare `$`, an open quote, a backslash at the end)
// gives null: env runs nothing then, and the caller reports it as opaque.

const CONTROL: Readonly<Record<string, string>> = {
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

/** Shell text for a literal run. */
export function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

export function splitEnvString(str: string): string[] | null {
  const words: string[] = [];
  // The word being built: shell text so far, and the literal run not yet quoted.
  let word: string | null = null;
  let run = "";
  let quote: "'" | '"' | null = null;

  const flush = (): string => {
    const text = (word ?? "") + (run === "" && word !== null ? "" : shellQuote(run));
    run = "";
    return text;
  };
  const endWord = (): void => {
    if (word === null) return;
    words.push(flush());
    word = null;
  };

  for (let i = 0; i < str.length; i++) {
    const ch = str.charAt(i);
    if (quote === "'") {
      const next = str.charAt(i + 1);
      if (ch === "'") quote = null;
      else if (ch === "\\" && (next === "\\" || next === "'")) {
        run += next;
        i++;
      } else run += ch;
      continue;
    }
    if (quote === null && /\s/.test(ch)) {
      endWord();
      continue;
    }
    if (quote === null && ch === "#" && word === null) break;
    word ??= "";
    if (ch === '"') {
      quote = quote === null ? '"' : null;
      continue;
    }
    if (quote === null && ch === "'") {
      quote = "'";
      continue;
    }
    if (ch === "$") {
      const name = /^\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(str.slice(i + 1));
      if (!name) return null;
      word = `${flush()}"\${${name[1]}}"`;
      i += name[0].length;
      continue;
    }
    if (ch !== "\\") {
      run += ch;
      continue;
    }
    const next = str.charAt(i + 1);
    i++;
    if (next === "_") {
      if (quote === null) endWord();
      else run += " ";
    } else if (next === "c") {
      if (quote !== null) return null;
      endWord();
      return words;
    } else if (next in CONTROL) {
      run += CONTROL[next];
    } else if (next !== "" && "#$\"'\\".includes(next)) {
      run += next;
    } else {
      return null;
    }
  }
  if (quote !== null) return null;
  endWord();
  return words;
}
