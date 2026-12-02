/**
 * @noctcore/uploads-redis: the GrantStore port on Redis 6.2 or later. Grants
 * are written once with their TTL (SET NX PX) and spent with one GETDEL, so
 * of any number of concurrent commits exactly one gets the grant.
 */
export {
  DEFAULT_GRANT_PREFIX,
  MIN_REDIS_VERSION,
  RedisGrantStore,
  redisGrantStore,
  redisVersionOf,
  type RedisGrantStoreOptions,
} from './grant-store';
