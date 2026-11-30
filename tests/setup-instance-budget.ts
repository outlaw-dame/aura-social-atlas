// Atlas's share of Fedizen's per-minute limit (src/lib/fedizen-instance-budget.ts) is one count for the whole
// process, and `bun test` runs every file in one process within the same minute. Each test starts with a full
// minute, as each test stands for its own moment; tests of the budget itself spend it on purpose.
import { beforeEach } from 'bun:test';
import { fedizenGraphqlBudget, fedizenInstanceBudget } from '../src/lib/fedizen-instance-budget';

beforeEach(() => { fedizenInstanceBudget.reset(); fedizenGraphqlBudget.reset(); });
