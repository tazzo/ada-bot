#!/usr/bin/env bash
# Deterministic directory indexer for tazvault (pure Bash, no LLM, no external runtime dependencies).
# Scans all directories from the repository root (excluding .git and internal tool dirs),
# reads META.md descriptions, lists key Markdown files per folder, generates index.md,
# index.html, and .index-timestamp, and logs missing META.md paths to indexer-errors.log.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INDEX_FILE="${ROOT_DIR}/index.md"
HTML_INDEX_FILE="${ROOT_DIR}/index.html"
TIMESTAMP_FILE="${ROOT_DIR}/.index-timestamp"
ERROR_LOG="${ROOT_DIR}/indexer-errors.log"

SCAN_TIMESTAMP="$(date -Is)"
TMP_INDEX="$(mktemp)"
TMP_HTML="$(mktemp)"
TMP_HTML_ROWS="$(mktemp)"
TMP_ERRORS="$(mktemp)"
cleanup() {
  rm -f "$TMP_INDEX" "$TMP_HTML" "$TMP_HTML_ROWS" "$TMP_ERRORS"
}
trap cleanup EXIT

html_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  printf '%s' "$s"
}

url_encode_path() {
  local s="$1"
  s="${s//%/%25}"
  s="${s// /%20}"
  s="${s//#/%23}"
  s="${s//\?/%3F}"
  printf '%s' "$s"
}

# Extract a concise single-line description from a META.md file.
# Skips leading blank lines and the top-level Markdown heading (# ...),
# then joins up to the first paragraph of descriptive lines.
extract_meta_description() {
  local meta_file="$1"
  local line=""
  local desc=""
  local started=0

  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    if [[ "$started" -eq 0 && -z "${line//[[:space:]]/}" ]]; then
      continue
    fi
    if [[ "$started" -eq 0 && "$line" == \#* ]]; then
      started=1
      continue
    fi
    started=1
    if [[ -z "${line//[[:space:]]/}" ]]; then
      if [[ -n "$desc" ]]; then
        break
      fi
      continue
    fi
    if [[ "$line" == \#* ]]; then
      break
    fi
    if [[ -n "$desc" ]]; then
      desc="${desc} ${line}"
    else
      desc="$line"
    fi
  done < "$meta_file"

  printf '%s' "$desc"
}

# Collect Markdown files inside a directory (excluding META.md) into PRIORITIZED_MD_FILES,
# prioritizing entry-point docs first so index outputs stay scannable.
PRIORITIZED_MD_FILES=()
collect_prioritized_markdown_files() {
  local rel_path="$1"
  local abs_dir="${ROOT_DIR}/${rel_path}"
  local files=()
  local f=""
  local base=""
  local special=""

  PRIORITIZED_MD_FILES=()

  while IFS= read -r f; do
    base="${f##*/}"
    [[ "$base" == "META.md" ]] && continue
    files+=("$base")
  done < <(find "$abs_dir" -maxdepth 1 -type f -name '*.md' | LC_ALL=C sort)

  [[ "${#files[@]}" -eq 0 ]] && return 0

  for special in "INDEX.md" "README.md" "STATE.md" "OPEN.md" "SUMMARY.md" "SKILL.md"; do
    for base in "${files[@]}"; do
      if [[ "$base" == "$special" ]]; then
        PRIORITIZED_MD_FILES+=("$base")
      fi
    done
  done
  for base in "${files[@]}"; do
    case "$base" in
      INDEX.md|README.md|STATE.md|OPEN.md|SUMMARY.md|SKILL.md) ;;
      *) PRIORITIZED_MD_FILES+=("$base") ;;
    esac
  done
}

# Format Markdown key files cell (caps at 4 links to keep index.md compact).
format_markdown_files_cell() {
  local rel_path="$1"
  local total="${#PRIORITIZED_MD_FILES[@]}"
  local shown=0
  local out=""
  local base=""

  if [[ "$total" -eq 0 ]]; then
    printf '%s' "—"
    return 0
  fi

  for base in "${PRIORITIZED_MD_FILES[@]}"; do
    if [[ "$shown" -ge 4 ]]; then
      break
    fi
    if [[ -n "$out" ]]; then
      out="${out}, "
    fi
    out="${out}[${base}](${rel_path}/${base})"
    shown=$((shown + 1))
  done

  if [[ "$total" -gt "$shown" ]]; then
    out="${out} _(+$((total - shown)) more)_"
  fi

  printf '%s' "$out"
}

# Format HTML key files links (first 4 visible + expandable drawer for the rest).
format_html_files_cell() {
  local rel_path="$1"
  local total="${#PRIORITIZED_MD_FILES[@]}"
  local idx=0
  local base=""
  local href=""
  local label=""
  local primary_html=""
  local extra_html=""

  if [[ "$total" -eq 0 ]]; then
    printf '%s' '<span class="muted">—</span>'
    return 0
  fi

  for base in "${PRIORITIZED_MD_FILES[@]}"; do
    href="$(html_escape "$(url_encode_path "${rel_path}/${base}")")"
    label="$(html_escape "$base")"
    if [[ "$idx" -lt 4 ]]; then
      primary_html="${primary_html}<a class=\"file-pill\" href=\"${href}\">${label}</a>"
    else
      extra_html="${extra_html}<a class=\"file-pill\" href=\"${href}\">${label}</a>"
    fi
    idx=$((idx + 1))
  done

  if [[ -n "$extra_html" ]]; then
    printf '%s<details class="more-files"><summary>+%d altri</summary><div class="more-list">%s</div></details>' \
      "$primary_html" "$((total - 4))" "$extra_html"
  else
    printf '%s' "$primary_html"
  fi
}

dir_count=0
md_count=0
error_count=0

{
  printf '# TazVault Global Directory Index\n\n'
  printf 'Generated deterministically by `./indexer.sh`. Check `.index-timestamp` for scan freshness.\n\n'
  printf '| Directory | Description | Key Files |\n'
  printf '| --- | --- | --- |\n'
} > "$TMP_INDEX"

while IFS= read -r rel_path; do
  rel_path="${rel_path#./}"
  [[ -z "$rel_path" || "$rel_path" == "." ]] && continue

  dir_count=$((dir_count + 1))
  dir_name="${rel_path##*/}"
  meta_path="${ROOT_DIR}/${rel_path}/META.md"
  meta_missing=0

  if [[ -f "$meta_path" ]]; then
    desc="$(extract_meta_description "$meta_path")"
    if [[ -z "${desc//[[:space:]]/}" ]]; then
      desc="${dir_name} _(empty META.md)_"
      printf '%s EMPTY_META %s\n' "$SCAN_TIMESTAMP" "$rel_path" >> "$TMP_ERRORS"
      error_count=$((error_count + 1))
      meta_missing=1
    fi
  else
    desc="${dir_name} _(missing META.md)_"
    printf '%s MISSING_META %s\n' "$SCAN_TIMESTAMP" "$rel_path" >> "$TMP_ERRORS"
    error_count=$((error_count + 1))
    meta_missing=1
  fi

  collect_prioritized_markdown_files "$rel_path"
  md_count=$((md_count + ${#PRIORITIZED_MD_FILES[@]}))

  key_files="$(format_markdown_files_cell "$rel_path")"
  desc_md="${desc//|/\\|}"
  key_files="${key_files//|/\\|}"
  printf '| [`%s/`](%s/) | %s | %s |\n' "$rel_path" "$rel_path" "$desc_md" "$key_files" >> "$TMP_INDEX"

  top_group="${rel_path%%/*}"
  if [[ "$rel_path" == Tech/Projects* ]]; then
    section_group="Projects"
  elif [[ "$rel_path" == Tech/Tools/skills* ]]; then
    section_group="Skills"
  elif [[ "$rel_path" == Tech/Docs* ]]; then
    section_group="Docs"
  elif [[ "$rel_path" == Tech/Memory* ]]; then
    section_group="Memory"
  else
    section_group="$top_group"
  fi

  rel_href="$(html_escape "$(url_encode_path "${rel_path}/")")"
  rel_html="$(html_escape "${rel_path}/")"
  desc_html="$(html_escape "$desc")"
  files_html="$(format_html_files_cell "$rel_path")"
  search_blob="$(html_escape "${rel_path} ${desc} ${PRIORITIZED_MD_FILES[*]:-}")"
  row_class=""
  [[ "$meta_missing" -eq 1 ]] && row_class=" has-error"

  printf '<tr class="dir-row%s" data-group="%s" data-search="%s"><td class="col-dir"><a class="dir-link" href="%s"><code>%s</code></a></td><td class="col-desc">%s</td><td class="col-files">%s</td></tr>\n' \
    "$row_class" "$(html_escape "$section_group")" "$search_blob" "$rel_href" "$rel_html" "$desc_html" "$files_html" >> "$TMP_HTML_ROWS"
done < <(
  cd "$ROOT_DIR" && \
  find . \
    \( -name '.git' -o -name '.github' -o -name '.worktrees' \) -prune -o \
    -type d -print | LC_ALL=C sort
)

{
  printf '\n'
  printf -- '- Directories indexed: %d\n' "$dir_count"
  printf -- '- Metadata anomalies: %d (see `indexer-errors.log`)\n' "$error_count"
} >> "$TMP_INDEX"

# Count root-level markdown files (e.g. AGENTS.md, index.md) as well
root_md_count="$(find "$ROOT_DIR" -maxdepth 1 -type f -name '*.md' | wc -l | tr -d '[:space:]')"
total_md_count=$((md_count + root_md_count))

{
  cat <<HTML_HEAD
<!DOCTYPE html>
<html lang="it">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>TazVault — Global Directory Index</title>
  <style>
    :root {
      --bg: #f7f8fa;
      --surface: #ffffff;
      --surface-alt: #f1f4f8;
      --border: #dfe4ec;
      --text: #161b22;
      --muted: #5c6675;
      --accent: #0969da;
      --accent-soft: #e8f1fc;
      --ok: #1a7f37;
      --ok-soft: #dafbe1;
      --err: #cf222e;
      --err-soft: #ffebe9;
      --radius: 10px;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1117;
        --surface: #161b22;
        --surface-alt: #1f2630;
        --border: #30363d;
        --text: #e6edf3;
        --muted: #8b949e;
        --accent: #58a6ff;
        --accent-soft: #16263a;
        --ok: #3fb950;
        --ok-soft: #132d1c;
        --err: #f85149;
        --err-soft: #38181a;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px 20px 48px;
      background: var(--bg);
      color: var(--text);
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
    }
    .container { max-width: 1320px; margin: 0 auto; }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-end;
      gap: 16px;
      margin-bottom: 18px;
    }
    h1 { margin: 0; font-size: 1.6rem; letter-spacing: -0.02em; }
    .subtitle { margin: 4px 0 0; color: var(--muted); font-size: 0.92rem; }
    .stats { display: flex; flex-wrap: wrap; gap: 8px; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      border-radius: 999px;
      font-size: 0.82rem;
      font-weight: 600;
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .badge-ok { background: var(--ok-soft); color: var(--ok); border-color: transparent; }
    .badge-err { background: var(--err-soft); color: var(--err); border-color: transparent; }
    .quick-nav {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 16px;
    }
    .quick-link {
      text-decoration: none;
      color: var(--accent);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 5px 11px;
      font-size: 0.84rem;
      font-weight: 500;
    }
    .quick-link:hover { border-color: var(--accent); background: var(--accent-soft); }
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
      margin-bottom: 14px;
    }
    .search-box {
      flex: 1 1 280px;
      padding: 9px 13px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-size: 0.94rem;
      outline: none;
    }
    .search-box:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
    .filters { display: flex; flex-wrap: wrap; gap: 6px; }
    .filter-btn {
      cursor: pointer;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      border-radius: 8px;
      padding: 6px 12px;
      font-size: 0.84rem;
      font-weight: 500;
    }
    .filter-btn.active {
      background: var(--accent);
      color: #ffffff;
      border-color: var(--accent);
    }
    .count-label { color: var(--muted); font-size: 0.85rem; margin-left: auto; }
    .table-wrap {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow-x: auto;
    }
    table { width: 100%; border-collapse: collapse; text-align: left; font-size: 0.9rem; }
    thead th {
      background: var(--surface-alt);
      padding: 11px 14px;
      font-size: 0.8rem;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
      border-bottom: 1px solid var(--border);
    }
    tbody td {
      padding: 10px 14px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    tbody tr:last-child td { border-bottom: none; }
    tbody tr:hover { background: var(--surface-alt); }
    tr.has-error { background: var(--err-soft); }
    .col-dir { white-space: nowrap; width: 24%; }
    .col-desc { width: 42%; }
    .col-files { width: 34%; }
    .dir-link { color: var(--accent); text-decoration: none; font-weight: 600; }
    .dir-link:hover { text-decoration: underline; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.84rem;
    }
    .file-pill {
      display: inline-block;
      margin: 2px 5px 2px 0;
      padding: 2px 8px;
      border-radius: 6px;
      background: var(--accent-soft);
      color: var(--accent);
      text-decoration: none;
      font-size: 0.8rem;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .file-pill:hover { text-decoration: underline; }
    .more-files { margin-top: 4px; }
    .more-files summary {
      cursor: pointer;
      color: var(--muted);
      font-size: 0.8rem;
      user-select: none;
    }
    .more-list { margin-top: 4px; }
    .muted { color: var(--muted); }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>TazVault — Global Directory Index</h1>
        <p class="subtitle">Generato automaticamente da <code>./indexer.sh</code> &middot; Scansione: <code>$(html_escape "$SCAN_TIMESTAMP")</code></p>
      </div>
      <div class="stats">
        <span class="badge">${dir_count} directory</span>
        <span class="badge">${total_md_count} file Markdown</span>
        <span class="badge $( [[ "$error_count" -eq 0 ]] && printf 'badge-ok' || printf 'badge-err' )">${error_count} anomalie META</span>
      </div>
    </header>

    <nav class="quick-nav" aria-label="Accesso rapido">
      <a class="quick-link" href="AGENTS.md">AGENTS.md</a>
      <a class="quick-link" href="Tech/Memory/STATE.md">STATE.md</a>
      <a class="quick-link" href="Tech/Memory/OPEN.md">OPEN.md</a>
      <a class="quick-link" href="Tech/Memory/SUMMARY.md">SUMMARY.md</a>
      <a class="quick-link" href="Tech/Docs/INDEX.md">Tech/Docs/INDEX.md</a>
      <a class="quick-link" href="Tech/Rules/golden-rules.md">golden-rules.md</a>
      <a class="quick-link" href="index.md">index.md</a>
      <a class="quick-link" href="graph.html">graph.html</a>
      <a class="quick-link" href="link-errors.log">link-errors.log</a>
    </nav>

    <div class="toolbar">
      <input id="search" class="search-box" type="search" placeholder="Cerca cartella, descrizione o file (es. job, hetzner, skill, restic)..." autocomplete="off">
      <div class="filters" role="group" aria-label="Filtra per area">
        <button class="filter-btn active" data-group="ALL">Tutte</button>
        <button class="filter-btn" data-group="Life">Life</button>
        <button class="filter-btn" data-group="Tech">Tech</button>
        <button class="filter-btn" data-group="Projects">Projects</button>
        <button class="filter-btn" data-group="Skills">Skills</button>
        <button class="filter-btn" data-group="Docs">Docs</button>
        <button class="filter-btn" data-group="Memory">Memory</button>
      </div>
      <span id="visible-count" class="count-label">${dir_count} visibili</span>
    </div>

    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Directory</th>
            <th>Descrizione</th>
            <th>File Markdown</th>
          </tr>
        </thead>
        <tbody id="dir-tbody">
HTML_HEAD
  cat "$TMP_HTML_ROWS"
  cat <<'HTML_TAIL'
        </tbody>
      </table>
    </div>
  </div>
  <script>
    (function () {
      const searchEl = document.getElementById("search");
      const countEl = document.getElementById("visible-count");
      const rows = Array.from(document.querySelectorAll("#dir-tbody tr"));
      const buttons = Array.from(document.querySelectorAll(".filter-btn"));
      let activeGroup = "ALL";

      function applyFilter() {
        const q = searchEl.value.trim().toLowerCase();
        let shown = 0;
        for (const row of rows) {
          const group = row.dataset.group || "";
          const haystack = (row.dataset.search || "").toLowerCase();
          const groupMatch =
            activeGroup === "ALL" ||
            group === activeGroup ||
            (activeGroup === "Tech" && ["Tech", "Projects", "Skills", "Docs", "Memory"].includes(group));
          const textMatch = !q || haystack.includes(q);
          const visible = groupMatch && textMatch;
          row.classList.toggle("hidden", !visible);
          if (visible) shown++;
        }
        countEl.textContent = shown + " visibili";
      }

      searchEl.addEventListener("input", applyFilter);
      for (const btn of buttons) {
        btn.addEventListener("click", function () {
          activeGroup = btn.dataset.group;
          for (const b of buttons) b.classList.toggle("active", b === btn);
          applyFilter();
        });
      }
    })();
  </script>
</body>
</html>
HTML_TAIL
} > "$TMP_HTML"

chmod 644 "$TMP_INDEX" "$TMP_HTML" "$TMP_ERRORS"
mv "$TMP_INDEX" "$INDEX_FILE"
mv "$TMP_HTML" "$HTML_INDEX_FILE"
mv "$TMP_ERRORS" "$ERROR_LOG"
printf '%s\n' "$SCAN_TIMESTAMP" > "$TIMESTAMP_FILE"

printf 'Indexed %d directories (%d errors).\n' "$dir_count" "$error_count"
