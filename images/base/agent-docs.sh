#!/bin/bash
# Install shipped help without touching unrelated files or rewriting identical docs.

sync_agent_docs() (
  local source=$1 dest=$2/docs/agent file name manifest next
  manifest=$dest/.shipped
  [[ ! -L ${dest%/*} && ! -L $dest && ! -L $manifest ]] || return 1
  [[ -f $source/overview.md ]] || return 1
  if [[ -f $manifest ]] && diff -qr --no-dereference --exclude=.shipped -- "$source" "$dest" >/dev/null; then return; fi
  install -d -m 755 -- "${dest%/*}" "$dest"
  next=$(mktemp -- "$dest/.shipped.XXXXXXXX")
  trap 'rm -f -- "$next"' EXIT

  shopt -s nullglob
  for file in "$source/"*.md; do
    [[ -f $file && ! -L $file ]] || continue
    name=${file##*/}
    if [[ $source == "$dest" ]]; then
      # Provisioning extracted these files directly into the installation.
      chmod 644 -- "$file"
    elif [[ ! -f $dest/$name || -L $dest/$name ]] || ! cmp -s -- "$file" "$dest/$name"; then
      install -T -m 644 -- "$file" "$dest/$name"
    fi
    printf '%s\0' "$name" >> "$next"
  done

  # Drop only names recorded by the last successful sync.
  if [[ -f $manifest ]]; then
    while IFS= read -r -d '' name; do
      [[ $name == *.md && $name != */* ]] || return 1
      if [[ ! -f $source/$name && -f $dest/$name && ! -L $dest/$name ]]; then
        rm -- "$dest/$name"
      fi
    done < "$manifest"
  fi
  if ! cmp -s -- "$next" "$manifest"; then mv -fT -- "$next" "$manifest"; fi
)
