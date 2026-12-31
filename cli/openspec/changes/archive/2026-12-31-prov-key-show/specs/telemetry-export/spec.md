# Spec Delta

## MODIFIED Requirements

### Requirement: Explicit OTel initialization gated on consent and endpoint
The system SHALL initialize the OpenTelemetry Logs SDK via an explicit, idempotent `initOtel()` call from the entry point, only when consent is granted AND `OTEL_EXPORTER_OTLP_ENDPOINT` is set. The entry point SHALL NOT call it for `inflexa prov verify-file`, because that command promises no network access. The SDK SHALL use a resource with `service.name` `inflexa` and the package version, and SHALL export via a batch log record processor to `<endpoint>/v1/logs` (trailing slashes stripped) over OTLP/HTTP.

#### Scenario: Consent without endpoint
- **WHEN** consent is granted but `OTEL_EXPORTER_OTLP_ENDPOINT` is unset
- **THEN** no exporter is created and logging to file continues unaffected

#### Scenario: Consent and endpoint present
- **WHEN** consent is granted and the endpoint is set
- **THEN** log records are exported in batches to `<endpoint>/v1/logs` with the `inflexa` service resource

#### Scenario: Repeated initialization
- **WHEN** `initOtel()` is called more than once in a process
- **THEN** only the first call has effect

#### Scenario: The offline verifier exports nothing
- **WHEN** consent is granted, the endpoint is set, and `inflexa prov verify-file <path>` runs
- **THEN** no exporter is created and the process makes no request to the endpoint
