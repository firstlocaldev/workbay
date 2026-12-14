# Workbay

English | [Русский](README.ru.md)

Workbay gives you separate Windows workspaces on one PC. Each workspace is a profile: its own Windows in a VirtualBox VM, with its own proxy. All of its traffic goes through that proxy and nothing else, and the profile is isolated from your main system.

## How it works

A profile is two VMs:

- a Windows VM that you work in;
- a tiny gateway VM (Alpine Linux with sing-box, 256 MB of RAM) that sits between Windows and the internet.

The Windows VM is attached only to a private VirtualBox network that has nothing but the gateway on it. The gateway lets traffic out only to the profile's proxy (SOCKS5 or HTTP). If the proxy is down, the profile has no internet; it does not fall back to your real connection. Details are in [gateway/README.md](gateway/README.md).

Guest Additions are left out on purpose. They would give the guest a shared clipboard, shared folders and extra drivers, and that is exactly the kind of channel between the profile and your main system that we want to avoid.

Each profile also gets its own machine identity (hardware ids, locale, keyboard layouts), so two profiles do not look like the same computer.

## Requirements

- Windows 10 or 11, 64-bit
- Hardware virtualization turned on in BIOS/UEFI
- At least 8 GB of RAM. A profile needs at least 4 GB, and the memory slider leaves 8 GB to the host
- At least 60 GB of free disk space (the Windows template disk is 80 GB, but it grows as needed)
- At least 4 CPU cores are recommended: a profile takes at least 2 and the host keeps 2
- VirtualBox 7 (the setup wizard installs it)

## Install

1. Download `Workbay.exe` from the [Telegram channel](https://t.me/firstlocal) bot or from GitHub Releases.
2. Run it. If VirtualBox is missing, the wizard offers "Download and install VirtualBox". It downloads the installer from the official site and checks the checksum and Oracle's signature.
3. Build the Windows template (see below), then create profiles.

The exe is not code-signed, so Windows SmartScreen will warn you on first start. Choose "More info" and then "Run anyway", or build it yourself from source.

## Windows for the profiles

We do not distribute Windows images, because of the license. You need a Windows 10 ISO (64-bit, 22H2) from Microsoft. Press "Build from a Microsoft image" and pick the ISO. Workbay installs Windows unattended (20 to 40 minutes, no Windows window shown) and saves the result as a template. New profiles are copies of that template.

If someone gave you a ready-made template as a `.zip` or `.ova`, use "Import" instead.

## Using it

1. Press "Create", enter a name and the proxy (type, address, port, login, password). You can tick "Proxy supports UDP" if it does.
2. "Check proxy" shows the exit IP, region and time zone. Workbay adjusts the profile's time zone to match.
3. "Start" boots the gateway first and then Windows. "Stop" and "Delete" do what they say.
4. A desktop shortcut is created for each profile.

## Build from source

Needs Node 24.

```
npm ci
npm test
npm run build:exe
```

`npm run typecheck` runs the TypeScript check. The exe appears in `dist/`.

## Limitations

- No shared clipboard (see above). Use "Paste text from clipboard" to type text into a profile. It works with English letters when the profile has an English layout. To move files, use the shared files feature.
- VirtualBox only. No Hyper-V, VMware or other hypervisors. If Hyper-V is on, VirtualBox can run slowly; the window has a "Turn off Hyper-V" button (asks Windows for administrator permission, needs a restart).
- The exe is unsigned, see SmartScreen above.
- Windows 10 22H2 only for the template.
- Isolation depends on VirtualBox and the gateway rules. It is not a guarantee against a determined attacker, and a proxy you do not trust can see your traffic.

## Screenshots

The following are planned for `docs/screenshots/`:

- `profiles.png`: the main window with the profile list
- `create.png`: the "Create" form with proxy settings
- `proxy-check.png`: result of "Check proxy"
- `template.png`: template build screen ("Build from a Microsoft image")
- `virtualbox-setup.png`: the VirtualBox install step
- `profile-running.png`: a running profile with its desktop

## Links

- Telegram: [t.me/firstlocal](https://t.me/firstlocal)
- Source: [github.com/firstlocaldev/workbay](https://github.com/firstlocaldev/workbay)

## License

MIT, see [LICENSE](LICENSE).
