// GET /api/leaves : everything the page needs to draw the tree.
import { getState, TOTAL, FOUNDERS } from '../lib/store.js';
import { json } from '../lib/http.js';

export async function GET() {
  try {
    const { leaves, reserved } = await getState();
    // Cached for a few seconds at the edge (this is what keeps database use low on a busy day) so a flood of visitors does not hammer the database.
    return json(200, { total: TOTAL, founders: FOUNDERS, leaves, reserved },
      { 'Cache-Control': 'public, s-maxage=5, stale-while-revalidate=30' });
  } catch (e) {
    console.error('leaves failed', e);
    return json(500, { error: 'Could not load the tree' });
  }
}
