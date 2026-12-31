# Folders for Paseo

A folder tree in the sidebar with one conversation per folder, instructions that subfolders inherit, quick chats, and forks.

![The folder tree beside a conversation](assets/folders.png)

## Install

```bash
paseo plugin install github:bparrish0/paseo-folders
```

Needs Paseo 0.23.0 or later on the computer that runs the daemon, and 0.22.4 or later in each app. Plugins are trusted code: they run with your permissions.

Then select Folders in Settings, Sidebar, and check the root folder in the settings of the plugin before you make the first folder. It works on its own, and alongside [Assistant](https://github.com/bparrish0/paseo-assistant).

[OVERVIEW.md](OVERVIEW.md) explains how it works, what it reads and where that goes, and its limits.

## Develop

```bash
npm install
npm run typecheck
paseo plugin install "$PWD"
paseo plugin reload paseo-folders
```

There is no build step. Paseo compiles the source.

## License

MIT. The icon uses a shape from [Lucide](https://lucide.dev) (ISC).
