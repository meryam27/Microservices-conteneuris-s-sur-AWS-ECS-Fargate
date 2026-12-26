const { NodeTracerProvider } = require("@opentelemetry/sdk-trace-node");
const { BatchSpanProcessor } = require("@opentelemetry/sdk-trace-base");
const { AWSXRayIdGenerator } = require("@opentelemetry/id-generator-aws-xray");
const { resourceFromAttributes } = require("@opentelemetry/resources");
const {
  OTLPTraceExporter,
} = require("@opentelemetry/exporter-trace-otlp-http");
const {
  context,
  trace,
  propagation,
  SpanStatusCode,
} = require("@opentelemetry/api");
const provider = new NodeTracerProvider({
  idGenerator: new AWSXRayIdGenerator(),
  resource: resourceFromAttributes({ "service.name": process.env.SERVICE }),
  spanProcessors: process.env.OTEL
    ? [new BatchSpanProcessor(new OTLPTraceExporter())]
    : [],
});
provider.register();
exports.span = (name, kind, headers, fn) =>
  trace
    .getTracer("manara")
    .startActiveSpan(
      name,
      { kind },
      propagation.extract(context.active(), headers),
      async (s) => {
        try {
          const out = {};
          propagation.inject(context.active(), out);
          return await fn(out, s.spanContext().traceId);
        } catch (e) {
          s.setStatus({ code: SpanStatusCode.ERROR });
          throw e;
        } finally {
          s.end();
        }
      },
    );
exports.close = () => provider.shutdown();
