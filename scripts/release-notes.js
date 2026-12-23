// Prints the CHANGELOG.md section for the version in package.json. Fails if there isn't one.
import { readFileSync } from 'node:fs';

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const { version } = JSON.parse(read('package.json'));
const section = read('CHANGELOG.md').split(/^## /m).slice(1)
  .find((text) => text.split(/\s/, 1)[0] === version);
const notes = section?.slice(section.indexOf('\n')).trim();

if (!notes) {
  console.error(`CHANGELOG.md has no notes for ${version}. Add a "## ${version}" section.`);
  process.exit(1);
}
console.log(notes);
