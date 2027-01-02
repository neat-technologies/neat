"""#2657: the environment the hosting platform reports, only when the app is
proven to run there. Variable names are the ones measured on the issue; the
values are made up."""

from neat_otel._discover import apply_neat_env, platform_environment

VERCEL_RUNNING = {"VERCEL_DEPLOYMENT_ID": "dpl_x", "VERCEL_REGION": "fra1"}
RAILWAY_RUNNING = {"RAILWAY_DEPLOYMENT_ID": "d-1"}


def label(env, argv=()):
    e = dict(env)
    e.setdefault("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "http://127.0.0.1:9/v1/traces")
    apply_neat_env(e, cwd="/", argv=list(argv))
    return e.get("OTEL_RESOURCE_ATTRIBUTES")


def test_labels_a_running_vercel_deployment():
    assert label({**VERCEL_RUNNING, "VERCEL_ENV": "production"}) == "deployment.environment.name=production"
    assert label({**VERCEL_RUNNING, "VERCEL_ENV": "preview", "VERCEL_TARGET_ENV": "staging"}) == "deployment.environment.name=staging"


def test_labels_a_running_railway_deployment():
    assert label({**RAILWAY_RUNNING, "RAILWAY_ENVIRONMENT_NAME": "production"}) == "deployment.environment.name=production"
    assert label({"RAILWAY_REPLICA_ID": "r-1", "RAILWAY_ENVIRONMENT_NAME": "staging"}) == "deployment.environment.name=staging"


def test_never_labels_a_laptop_or_a_build():
    assert label({"VERCEL_REGION": "dev1", "VERCEL_ENV": "development"}) is None
    # `vercel env pull` into a local run: production names, no proof.
    assert label({"VERCEL_ENV": "production", "VERCEL_TARGET_ENV": "production"}) is None
    assert label({"VERCEL_DEPLOYMENT_ID": "dpl_x", "VERCEL_ENV": "production"}) is None
    assert label({"RAILWAY_ENVIRONMENT_NAME": "production"}) is None


def test_never_defaults_to_production():
    assert label(dict(VERCEL_RUNNING)) is None
    assert label({**RAILWAY_RUNNING, "RAILWAY_ENVIRONMENT_NAME": "  "}) is None
    assert platform_environment({}) is None


def test_the_customers_label_wins_and_attributes_are_appended_to():
    assert label({**VERCEL_RUNNING, "VERCEL_ENV": "production", "OTEL_RESOURCE_ATTRIBUTES": "deployment.environment=staging"}) == "deployment.environment=staging"
    assert label({**RAILWAY_RUNNING, "RAILWAY_ENVIRONMENT_NAME": "production", "OTEL_RESOURCE_ATTRIBUTES": "service.name=web,team=core"}) == "service.name=web,team=core,deployment.environment.name=production"


def test_a_label_on_the_command_line_wins():
    assert label({**RAILWAY_RUNNING, "RAILWAY_ENVIRONMENT_NAME": "production"}, argv=["--resource_attributes", "deployment.environment.name=qa"]) is None


def test_percent_encodes_reserved_characters():
    assert label({**RAILWAY_RUNNING, "RAILWAY_ENVIRONMENT_NAME": "pr 12, a=b"}) == "deployment.environment.name=pr%2012%2C%20a%3Db"
