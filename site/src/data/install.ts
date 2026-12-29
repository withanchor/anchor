/**
 * What follows `@withanchor/cli` in a command that installs or runs the
 * version this tree describes: npm's `beta` tag while that version is a
 * pre-release, and nothing once it is released. It is read from
 * packages/cli/package.json, so the landing page needs no change when the
 * version is raised.
 */
import cli from '../../../packages/cli/package.json' with { type: 'json' };

export const installTag: '' | '@beta' = cli.version.includes('-') ? '@beta' : '';
