/**
 * What the docs tag as new: what this release has and the one before it on
 * npm's `latest`, 0.1.0, did not. Its betas are not counted: whoever installs
 * without a tag goes from 0.1.0 to this.
 *
 * The sidebar tags these pages, or the whole group where every page in it is
 * new, and each page has the tag beside its tools. A new section on an older
 * page has `<span class="new-tag">New in <version></span>` under its heading.
 * site/test/docs.test.ts fails when the packages move on to another minor
 * version, so that a tag does not outlive what it says.
 */
export const NEW_IN = '0.2.0';

/** The group of the sidebar in which everything is new. */
export const NEW_GROUP = 'Selling';

/** Pages about something new, outside that group. */
export const NEW_PAGES: readonly string[] = ['/docs/setup/', '/docs/two-networks/', '/docs/sell/', '/docs/mpp/', '/docs/change-rule/', '/docs/sell-by-hand/'];

/** The tag as the sidebar shows it, in the site's green. */
export const NEW_BADGE = { text: 'New', variant: 'default' } as const;
