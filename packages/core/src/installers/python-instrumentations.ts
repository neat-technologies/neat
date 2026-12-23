// Python library -> OpenTelemetry instrumentation package, vendored as data
// (ADR-322). This is the table `opentelemetry-bootstrap` reads, copied from
// opentelemetry-instrumentation 0.67b2, `opentelemetry/instrumentation/bootstrap_gen.py`:
// https://github.com/open-telemetry/opentelemetry-python-contrib/blob/v0.67b2/opentelemetry-instrumentation/src/opentelemetry/instrumentation/bootstrap_gen.py
// Regenerate it from that file for a new release; don't edit entries by hand,
// except the rows left out on purpose, each marked where it would be.
// `opentelemetry-bootstrap -a install` resolves the same table against what is
// installed at runtime; NEAT applies it to the manifest and lockfile instead,
// so the patch is the same every time.

export const INSTRUMENTATION_RELEASE = "0.67b2"

export const BOOTSTRAP_LIBRARIES: ReadonlyArray<{ library: string; instrumentation: string }> = [
  { library: "openai >= 1.26.0, < 3", instrumentation: "opentelemetry-instrumentation-openai-v2" },
  { library: "google-cloud-aiplatform >= 1.64", instrumentation: "opentelemetry-instrumentation-vertexai>=2.0b0" },
  { library: "aio_pika >= 7.2.0, < 11.0.0", instrumentation: "opentelemetry-instrumentation-aio-pika==0.67b2" },
  { library: "aiohttp ~= 3.0", instrumentation: "opentelemetry-instrumentation-aiohttp-client==0.67b2" },
  { library: "aiohttp ~= 3.0", instrumentation: "opentelemetry-instrumentation-aiohttp-server==0.67b2" },
  { library: "aiokafka >= 0.8, < 1.0", instrumentation: "opentelemetry-instrumentation-aiokafka==0.67b2" },
  { library: "aiopg >= 0.13.0, < 2.0.0", instrumentation: "opentelemetry-instrumentation-aiopg==0.67b2" },
  { library: "asgiref ~= 3.0", instrumentation: "opentelemetry-instrumentation-asgi==0.67b2" },
  { library: "asyncclick ~= 8.0", instrumentation: "opentelemetry-instrumentation-asyncclick==0.67b2" },
  { library: "asyncpg >= 0.12.0", instrumentation: "opentelemetry-instrumentation-asyncpg==0.67b2" },
  { library: "boto3 ~= 1.0", instrumentation: "opentelemetry-instrumentation-boto3sqs==0.67b2" },
  { library: "botocore ~= 1.0", instrumentation: "opentelemetry-instrumentation-botocore==0.67b2" },
  { library: "aiobotocore >= 2.0, < 4.0", instrumentation: "opentelemetry-instrumentation-botocore==0.67b2" },
  { library: "cassandra-driver ~= 3.25", instrumentation: "opentelemetry-instrumentation-cassandra==0.67b2" },
  { library: "scylla-driver ~= 3.25", instrumentation: "opentelemetry-instrumentation-cassandra==0.67b2" },
  { library: "celery >= 4.0, < 6.0", instrumentation: "opentelemetry-instrumentation-celery==0.67b2" },
  { library: "click >= 8.1.3, < 9.0.0", instrumentation: "opentelemetry-instrumentation-click==0.67b2" },
  { library: "confluent-kafka >= 1.8.2, < 3.0.0", instrumentation: "opentelemetry-instrumentation-confluent-kafka==0.67b2" },
  { library: "django >= 2.0", instrumentation: "opentelemetry-instrumentation-django==0.67b2" },
  { library: "falcon >= 1.4.1, < 5.0.0", instrumentation: "opentelemetry-instrumentation-falcon==0.67b2" },
  { library: "fastapi ~= 0.92", instrumentation: "opentelemetry-instrumentation-fastapi==0.67b2" },
  { library: "flask >= 1.0", instrumentation: "opentelemetry-instrumentation-flask==0.67b2" },
  { library: "grpcio >= 1.42.0", instrumentation: "opentelemetry-instrumentation-grpc==0.67b2" },
  { library: "httpx >= 0.18.0", instrumentation: "opentelemetry-instrumentation-httpx==0.67b2" },
  { library: "httpx2 >= 2.0.0", instrumentation: "opentelemetry-instrumentation-httpx==0.67b2" },
  { library: "jinja2 >= 2.7, < 4.0", instrumentation: "opentelemetry-instrumentation-jinja2==0.67b2" },
  { library: "kafka-python >= 2.0, < 4.0", instrumentation: "opentelemetry-instrumentation-kafka-python==0.67b2" },
  { library: "mysql-connector-python >= 8.0", instrumentation: "opentelemetry-instrumentation-mysql==0.67b2" },
  { library: "mysqlclient < 3", instrumentation: "opentelemetry-instrumentation-mysqlclient==0.67b2" },
  { library: "pika >= 0.12.0", instrumentation: "opentelemetry-instrumentation-pika==0.67b2" },
  { library: "psycopg >= 3.1.0", instrumentation: "opentelemetry-instrumentation-psycopg==0.67b2" },
  { library: "psycopg2 >= 2.7.3.1", instrumentation: "opentelemetry-instrumentation-psycopg2==0.67b2" },
  { library: "psycopg2-binary >= 2.7.3.1", instrumentation: "opentelemetry-instrumentation-psycopg2==0.67b2" },
  { library: "pymemcache >= 1.3.5, < 5", instrumentation: "opentelemetry-instrumentation-pymemcache==0.67b2" },
  { library: "pymongo >= 3.1, < 5.0", instrumentation: "opentelemetry-instrumentation-pymongo==0.67b2" },
  { library: "pymssql >= 2.1.5, < 3", instrumentation: "opentelemetry-instrumentation-pymssql==0.67b2" },
  { library: "PyMySQL < 2", instrumentation: "opentelemetry-instrumentation-pymysql==0.67b2" },
  { library: "pyramid >= 1.7", instrumentation: "opentelemetry-instrumentation-pyramid==0.67b2" },
  { library: "redis >= 2.6", instrumentation: "opentelemetry-instrumentation-redis==0.67b2" },
  { library: "remoulade >= 0.50", instrumentation: "opentelemetry-instrumentation-remoulade==0.67b2" },
  { library: "requests ~= 2.0", instrumentation: "opentelemetry-instrumentation-requests==0.67b2" },
  { library: "sqlalchemy >= 1.4.3, < 2.2.0", instrumentation: "opentelemetry-instrumentation-sqlalchemy==0.67b2" },
  { library: "starlette >= 0.13", instrumentation: "opentelemetry-instrumentation-starlette==0.67b2" },
  { library: "structlog >= 21.1", instrumentation: "opentelemetry-instrumentation-structlog==0.67b2" },
  // Left out on purpose: upstream's `psutil >= 5` row maps to the system
  // metrics instrumentation. psutil is a common transitive dependency, and
  // system metrics add nothing to the trace graph NEAT reads.
  { library: "tornado >= 5.1.1", instrumentation: "opentelemetry-instrumentation-tornado==0.67b2" },
  { library: "tortoise-orm >= 0.17.0", instrumentation: "opentelemetry-instrumentation-tortoiseorm==0.67b2" },
  // Left out on purpose: upstream's `pydantic >= 1.10.2` row also maps to the
  // Tortoise ORM instrumentation (Tortoise models are pydantic models), but
  // pydantic is in nearly every FastAPI app, so it would add Tortoise's
  // instrumentation to apps with no Tortoise. The `tortoise-orm` row above
  // covers the apps that use it.
  { library: "urllib3 >= 1.0.0, < 3.0.0", instrumentation: "opentelemetry-instrumentation-urllib3==0.67b2" },
]

// Installed by `opentelemetry-bootstrap` whatever the app uses.
export const BOOTSTRAP_DEFAULTS: readonly string[] = [
  "opentelemetry-instrumentation-asyncio==0.67b2",
  "opentelemetry-instrumentation-dbapi==0.67b2",
  "opentelemetry-instrumentation-exceptions==0.67b2",
  "opentelemetry-instrumentation-logging==0.67b2",
  "opentelemetry-instrumentation-sqlite3==0.67b2",
  "opentelemetry-instrumentation-threading==0.67b2",
  "opentelemetry-instrumentation-urllib==0.67b2",
  "opentelemetry-instrumentation-wsgi==0.67b2",
]

// NEAT's own rule, not upstream's: an ORM instrumentation that already traces
// every query its drivers run. A driver's instrumentation is left out only when
// the service's own code doesn't import the driver (DRIVER_MODULES): a direct
// query outside SQLAlchemy would otherwise lose its span. With both installed, each query makes two DB
// CLIENT spans that are siblings or separate traces (never nested), so ingest
// can't fold them. The SQLAlchemy span carries db.system, db.statement,
// db.name and the peer host on its own. Django's instrumentation makes no DB
// spans, so it covers nothing here.
export const ORM_COVERS: Readonly<Record<string, readonly string[]>> = {
  'opentelemetry-instrumentation-sqlalchemy': [
    'opentelemetry-instrumentation-psycopg',
    'opentelemetry-instrumentation-psycopg2',
    'opentelemetry-instrumentation-asyncpg',
    'opentelemetry-instrumentation-sqlite3',
  ],
}

// The libraries a service depends on to use each driver (sqlite3 is stdlib).
export const DRIVER_LIBRARIES: Readonly<Record<string, readonly string[]>> = {
  'opentelemetry-instrumentation-psycopg': ['psycopg'],
  'opentelemetry-instrumentation-psycopg2': ['psycopg2', 'psycopg2-binary'],
  'opentelemetry-instrumentation-asyncpg': ['asyncpg'],
  'opentelemetry-instrumentation-sqlite3': [],
}

// The module a service imports to use each driver directly.
export const DRIVER_MODULES: Readonly<Record<string, string>> = {
  'opentelemetry-instrumentation-psycopg': 'psycopg',
  'opentelemetry-instrumentation-psycopg2': 'psycopg2',
  'opentelemetry-instrumentation-asyncpg': 'asyncpg',
  'opentelemetry-instrumentation-sqlite3': 'sqlite3',
}
