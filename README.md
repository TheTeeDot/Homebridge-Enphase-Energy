# Homebridge Enphase Energy

Shows your Enphase grid and solar energy in Apple Home's Energy view.

The plugin reads your Envoy (IQ Gateway) over your home network and publishes the readings through Matter, which is the only thing the Energy view reads.

> [!NOTE]
> **Early version.** It has been tested against sample Envoy data and inside Homebridge 2.6, but not yet with a real Envoy or in Apple Home.

## What you get

| In Apple Home | Shows | Matter type |
| --- | --- | --- |
| **Grid** | Power now, energy imported and energy exported | Electrical meter, which Apple Home uses as the whole-home figure |
| **Solar** | Power now and energy produced | Electrical sensor |

Batteries are planned next.

Matter counts power coming in as positive and power going out as negative. Solar production and grid export are therefore sent as negative power.

## What you need

- Homebridge 2.5 or later, with Matter turned on for the bridge that runs this plugin
- iOS 27 and a home hub on tvOS 27, or later
- An Envoy on the same network
- For the grid, a grid meter on the Envoy (`net-consumption`). Without a production meter, solar uses the totals from the microinverters.

It can run beside another Enphase plugin.

## Install

In the Homebridge UI, open **Plugins**, search for `homebridge-enphase-energy` and install it. Then:

1. In the Homebridge UI, open the plugin's settings. Enter your Envoy's address and your Enphase account, and save.
2. Open the plugin's bridge settings, run it as a child bridge, and turn on **Matter** for it.
3. Restart Homebridge. The log should list your Envoy's meters, then say that Grid and Solar were added.
4. In Apple Home, choose **Add Accessory** and use the child bridge's **Matter** code.

## Settings

| Setting | Key | Default | |
| --- | --- | --- | --- |
| Envoy address | `host` | `envoy.local` | IP address or host name only |
| Enphase account email | `username` | | Used to get an access token |
| Enphase account password | `password` | | |
| Access token | `token` | | Use instead of the account. Get one from [entrez.enphaseenergy.com](https://entrez.enphaseenergy.com) |
| Show the grid | `grid` | `true` | |
| Show solar | `solar` | `true` | |
| Seconds between readings | `pollSeconds` | `30` | 15 to 300 |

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

- Totals come from the Envoy's own meters, not from adding up live power.
- They start at zero when you first run the plugin. Energy used while Homebridge is off is added when it comes back.
- They never go down. A brief bad reading is ignored, and if the Envoy is replaced, counting carries on from the old total.
- If the Envoy can't be reached, live power goes blank and the totals stay as they were.

## Privacy

- The plugin only reads from the Envoy. It never changes its settings.
- Your email and password go only to Enphase's sign-in service. The access token is saved in your Homebridge storage folder, in a file only Homebridge's user can read.
- Serial numbers, tokens and passwords are kept out of the log.
- The Envoy uses a certificate it made itself, which can't be verified. Use an address you know belongs to your Envoy.

## Development

```sh
npm install
npm run lint
npm test
npm run build
```

To release, change the version with `npm version <number> --no-git-tag-version` and merge it to `main`. GitHub then runs the checks and publishes it to npm.

Unofficial. Not affiliated with or endorsed by Enphase Energy or Apple. [MIT licence](LICENSE).
