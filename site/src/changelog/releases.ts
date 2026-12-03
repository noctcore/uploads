// The release data the changelog page renders: `changelog/releases.json` at the
// repo root, the same file the GitHub release notes are rendered from, checked
// and arranged by the shared model of `@noctcore/harness/release-notes` with
// the repository's release notes configuration.
import rawConfig from '../../../.noctcore/release-notes.json';
import rawData from '../../../changelog/releases.json';
import {
  buildChangelogView,
  parseReleaseData,
  parseReleaseNotesConfig,
} from '@noctcore/harness/release-notes';

export const config = parseReleaseNotesConfig(rawConfig);
export const releaseData = parseReleaseData(rawData, config.shape);
export const changelog = buildChangelogView(releaseData, config);
