// Runs the example against docker-compose.yml (s3rver by default, RustFS with
// STORE=rustfs). See the README for the steps.
import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';

import { configureApp } from './app';
import { AppModule } from './app.module';
import { readConfig } from './config';
import { ensureBucket } from './bucket';

const config = readConfig(process.env);
const app = await NestFactory.create(AppModule.withConfig(config));

configureApp(app);

if (config.store === 'rustfs') await ensureBucket(config);

await app.listen(config.port);
process.stdout.write(`listening on ${config.origin} (store: ${config.store})\n`);
