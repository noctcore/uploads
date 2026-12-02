// The steps every way of starting the app shares (main.ts and the tests), in
// the order that matters: csrfGate goes on the Express app before Nest adds
// its body parsers at init, so a refused request is answered before anything
// reads its body.
import type { INestApplication } from '@nestjs/common';
import { csrfGate } from '@noctcore/auth-nestjs';

export function configureApp(app: INestApplication): void {
  app.use(csrfGate(app));
  app.enableShutdownHooks();
}
