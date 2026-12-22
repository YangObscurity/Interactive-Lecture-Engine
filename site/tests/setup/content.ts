/** Unit tests start from the bundled fixture, regardless of the developer or CI content selection. */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Keep the legacy variable as the test default so existing cases can replace it with a temporary root.
// Production precedence and force-demo behavior are exercised with explicit env objects in root-selection tests.
delete process.env.CONTENT_DIR
delete process.env.LECTURE_DEMO
process.env.LECTURE_CONTENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'templates', 'demo-content')
