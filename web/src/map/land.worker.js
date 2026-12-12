// Works out the land beside the page (MAP-06): laying out a big map takes seconds on a phone, and nothing on the page
// may wait for it. It gets what the page has (the items, the projection, the coverage report) and hands back the land.
import { workOut } from './land.js';

self.onmessage = ({ data }) => self.postMessage(workOut(data));
