# Working Instructions

- After modifying a plugin, do not stop at repository changes: apply the changes to the active installation under `~/.pi` as well. If the installation uses a local path or symlink, verify that it points to the updated code.
- Preserve existing user settings and changes to other plugins. Tell the user if `/reload` or a restart is required.
