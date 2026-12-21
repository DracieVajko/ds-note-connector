---
name: ds-note
description: Work with Synology Note Station on the user's own NAS - search and read notes, write or append Markdown, manage notebooks, tags and tasks, and undo a bad edit from the version history. Use whenever the user mentions their notes, DS Note, Note Station, a notebook, a checklist note or a Synology NAS.
---

# DS Note (Synology Note Station)

The `ds-note-connector` plugin exposes a Synology NAS Note Station account as
`dsnote_*` tools. Everything stays on the user's NAS; nothing is sent anywhere.

## When to use

- The user asks about "my notes", a notebook, a checklist note or a tag.
- You need to save a result as a note, or append to an existing one.
- The user mentions Synology, DS Note or Note Station.

## Tools

**Start here**

| Tool | Use it for |
|---|---|
| `dsnote_status` | Check the connection and which account/endpoint is in use. Call it first when something fails. |
| `dsnote_notebooks` | List notebooks with note counts; create or rename one. |
| `dsnote_tags` | List tags (with the notes that carry them) or create one. |

**Reading**

| Tool | Use it for |
|---|---|
| `dsnote_search` | Full-text search over titles and bodies. Returns ids, titles and snippets. |
| `dsnote_list_notes` | Notes in one notebook (or the recycle bin) without bodies. |
| `dsnote_get_note` | One note as Markdown, with notebook, tags, version and timestamps. |

**Writing**

| Tool | Use it for |
|---|---|
| `dsnote_create_note` | New note from Markdown in a notebook (headings, checkboxes, lists). |
| `dsnote_update_note` | Replace the body and/or change title, tags or star. It reads the current version first. |
| `dsnote_append_note` | Add to the end of a note without touching what is there. |
| `dsnote_attach_image` | Upload a local image file and append it to a note. |

**Recovering and deleting**

| Tool | Use it for |
|---|---|
| `dsnote_trash_note` | Soft delete - goes to the recycle bin. |
| `dsnote_restore_note` | Put a trashed note back into its notebook. |
| `dsnote_versions` | List a note's revisions or restore one - the undo after a bad edit. |

**Tasks and advanced**

| Tool | Use it for |
|---|---|
| `dsnote_todos` | The Note Station task list: list, create, update. |
| `dsnote_raw` | Direct `SYNO.NoteStation.*` call, for debugging only; it is not always available. |

## Workflow

1. `dsnote_status` once per session.
2. Find the note with `dsnote_search` (or `dsnote_list_notes` inside a notebook).
3. `dsnote_get_note` before editing - you need its current version.
4. Edit with `dsnote_update_note` / `dsnote_append_note`.
5. If an edit went wrong, `dsnote_versions` can restore the previous revision.

## Cautions

- Read before writing: a note body is replaced by `dsnote_update_note`, not merged.
- Deleting is a trash move (`dsnote_trash_note`), but restoring needs the note id.
- Never invent a notebook or note id - always get it from a list or search call.
