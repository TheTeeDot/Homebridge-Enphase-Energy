# Homebridge Enphase Energy

Shows your house consumption, grid, solar and battery power from Enphase in Apple Home's Energy view.

The plugin reads your Envoy (IQ Gateway) over your home network and publishes the readings through Matter, which is the only thing the Energy view reads.

> [!NOTE]
> **Early version.** All four tiles have been seen working with a real Envoy and Apple Home, but only in one home so far.

## What you get

| In Apple Home | Power now | Energy totals |
| --- | --- | --- |
| **House** | What the house is using. Apple Home shows this as **All Home** | Used |
| **Grid** | Positive when importing, negative when exporting | Imported and exported |
| **Solar** | Negative, because it is being produced | Produced |
| **Battery** | Positive when charging, negative when discharging | Charged and discharged |

Matter counts power coming in as positive and power going out as negative, which is where the signs come from. House is a Matter electrical meter and the others are electrical sensors, because Apple Home doesn't support Matter's own solar and battery types.

## What you need

- Homebridge 2.5 or later, with Matter turned on for the bridge that runs this plugin
- iOS 27 and a home hub on tvOS 27, or later
- An Envoy on the same network
- For house and grid, a grid meter on the Envoy (`net-consumption`). Without a production meter, solar uses the totals from the microinverters.

It can run beside another Enphase plugin.

## Install

In the Homebridge UI, open **Plugins**, search for `homebridge-enphase-energy` and install it. Then:

1. In the Homebridge UI, open the plugin's settings. Enter your Envoy's address and your Enphase account, and save.
2. Open the plugin's bridge settings, run it as a child bridge, and turn on **Matter** for it.
3. Restart Homebridge. The log should list your Envoy's meters, then say which devices were added.
4. In Apple Home, choose **Add Accessory** and use the child bridge's **Matter** code.

### Updating from 0.1

The main meter changed from Grid to House. After updating, remove the plugin's bridge from Apple Home and add it again with its Matter code. Otherwise Apple Home may keep showing the old layout.

## Settings

| Setting | Key | Default | |
| --- | --- | --- | --- |
| Envoy address | `host` | `envoy.local` | IP address or host name only |
| Enphase account email | `username` | | Used to get an access token |
| Enphase account password | `password` | | |
| Access token | `token` | | Use instead of the account. Get one from [entrez.enphaseenergy.com](https://entrez.enphaseenergy.com) |
| Show house consumption | `house` | `true` | |
| Show the grid | `grid` | `true` | |
| Show solar | `solar` | `true` | |
| Show batteries | `battery` | `true` | |
| Seconds between readings | `pollSeconds` | `30` | 15 to 300 |
| Envoy certificate code | `certificateCode` | | Leave empty, unless the log says that the certificate has changed |

```json
{
  "platforms": [
    {
      "platform": "EnphaseEnergy",
      "name": "Enphase Energy",
      "host": "192.168.1.50",
      "username": "you@example.com",
      "password": "your password"
    }
  ]
}
```

Envoy firmware 7 and later needs a sign-in. If your Enphase account uses multi-factor authentication, use an access token.

## How energy is counted

- Grid and solar totals come from the Envoy's own meters.
- Battery totals are an estimate, because the batteries have no energy meter. The plugin adds up their live power, so it misses anything that happens while Homebridge is off, and up to 5 minutes if Homebridge crashes.
- House consumption is grid import, plus solar, plus battery discharge, less grid export and battery charging. If the batteries don't answer, House goes blank until they do.
- House energy is also wrong for any time Homebridge is off, by as much as the batteries moved: too low if they were powering the house, too high if they were charging. Live power is not affected.
- They start at zero when you first run the plugin. Grid and solar energy from while Homebridge is off is added when it comes back.
- They never go down. A brief bad reading is ignored, a backup copy is kept in case the file is damaged, and if the Envoy is replaced, counting carries on from the old total.
- If the Envoy can't be reached, live power goes blank and the totals stay as they were.

## Privacy

- The plugin only reads from the Envoy. It never changes its settings.
- Your email and password go only to Enphase's sign-in service. The access token is saved in your Homebridge storage folder, in a file only Homebridge's user can read.
- Serial numbers, tokens and passwords are kept out of the log.
- The Envoy uses a certificate it made itself, which nobody else can vouch for. The plugin remembers the first one it sees and sends nothing to a device that shows a different one. After that it also refuses unsecured connections.
- Enphase's own certificate is always checked before your password is sent, even if certificate checks are turned off for the rest of Homebridge.

### If the Envoy's certificate changes

This can happen after a firmware update, or when the Envoy is replaced. The tiles go blank and the log gives a code. If you know why it changed, paste the code into **Envoy certificate code** in the settings and restart. If you don't, check that the address still belongs to your Envoy first.

If the log keeps saying that the Envoy refuses secure connections, and you are sure that yours only offers unsecured ones now, clear the certificate code setting, delete `homebridge-enphase-energy/certificate.json` from the Homebridge storage folder and restart.

## Development

```sh
npm install
npm run lint
npm test
npm run build
```

To release, change the version with `npm version <number> --no-git-tag-version`, add its notes to [CHANGELOG.md](CHANGELOG.md), and merge both to `main`. GitHub then runs the checks, publishes to npm and makes a release with those notes, which Homebridge shows with the update. The checks fail if a version has no notes.

Unofficial. Not affiliated with or endorsed by Enphase Energy or Apple. [MIT licence](LICENSE).
