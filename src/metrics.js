const config = require('./config');
const os = require('os');

const requests = Object.create(null);
const endpointLatencies = Object.create(null);
const http500Errors = Object.create(null);
const activeUsers = new Set();
const authenticationAttempts = { success: 0, failure: 0 };
const pizzaMetrics = { sold: 0, failures: 0, revenue: 0, latency: 0, purchases: 0 };

setInterval(() => {
  Object.entries(requests).forEach(([endpoint, count]) => {
    const [method, ...pathParts] = endpoint.split(' ');
    sendMetricToGrafana('http_requests_per_minute', count, 'gauge', '1', {
      method: method.slice(1, -1),
      path: pathParts.join(' '),
    });
  });

  Object.entries(http500Errors).forEach(([endpoint, count]) => {
    const [method, ...pathParts] = endpoint.split(' ');
    sendMetricToGrafana('http_500_errors_per_minute', count, 'gauge', '1', {
      method: method.slice(1, -1),
      path: pathParts.join(' '),
      status_code: '500',
    });
  });

  Object.entries(endpointLatencies).forEach(([endpoint, latency]) => {
    const [method, ...pathParts] = endpoint.split(' ');
    sendMetricToGrafana(
      'service_endpoint_latency_ms',
      latency.count ? latency.total / latency.count : 0,
      'gauge',
      'ms',
      { method, path: pathParts.join(' ') }
    );
  });

  sendMetricToGrafana('active_users_per_minute', activeUsers.size, 'gauge', '1');
  sendMetricToGrafana('cpu_usage_percentage', getCpuUsagePercentage(), 'gauge', '%');
  sendMetricToGrafana('memory_usage_percentage', getMemoryUsagePercentage(), 'gauge', '%');

  Object.entries(authenticationAttempts).forEach(([result, count]) => {
    sendMetricToGrafana('authentication_attempts_per_minute', count, 'gauge', '1', { result });
    authenticationAttempts[result] = 0;
  });

  sendMetricToGrafana('pizzas_sold_per_minute', pizzaMetrics.sold, 'gauge', '1');
  sendMetricToGrafana('pizza_creation_failures_per_minute', pizzaMetrics.failures, 'gauge', '1');
  sendMetricToGrafana('pizza_revenue_per_minute', pizzaMetrics.revenue, 'gauge', '1');
  sendMetricToGrafana(
    'pizza_creation_latency_ms',
    pizzaMetrics.purchases ? pizzaMetrics.latency / pizzaMetrics.purchases : 0,
    'gauge',
    'ms'
  );

  Object.keys(requests).forEach((endpoint) => {
    delete requests[endpoint];
  });
  Object.keys(http500Errors).forEach((endpoint) => {
    delete http500Errors[endpoint];
  });
  Object.keys(endpointLatencies).forEach((endpoint) => {
    delete endpointLatencies[endpoint];
  });
  activeUsers.clear();
}, 60 * 1000);

function requestTracker(req, res, next) {
  const endpoint = `[${req.method}] ${req.path}`;
  const startedAt = process.hrtime.bigint();
  requests[endpoint] = (requests[endpoint] || 0) + 1;
  if (req.user) {
    activeUsers.add(req.user.id);
  }
  res.once('finish', () => {
    const latency = Number(process.hrtime.bigint() - startedAt) / 1000000;
    const current = endpointLatencies[endpoint] || { total: 0, count: 0 };
    current.total += latency;
    current.count += 1;
    endpointLatencies[endpoint] = current;

    if (res.statusCode === 500) {
      http500Errors[endpoint] = (http500Errors[endpoint] || 0) + 1;
    }
  });
  next();
}

function recordAuthenticationAttempt(result) {
  authenticationAttempts[result] += 1;
}

function pizzaPurchase(success, latency, price) {
  pizzaMetrics.latency += latency;
  pizzaMetrics.purchases += 1;

  if (success) {
    pizzaMetrics.sold += 1;
    pizzaMetrics.revenue += price;
  } else {
    pizzaMetrics.failures += 1;
  }
}


function getCpuUsagePercentage() {
  const cpuUsage = os.loadavg()[0] / os.cpus().length;
  return Number((cpuUsage * 100).toFixed(2));
}

function getMemoryUsagePercentage() {
  const totalMemory = os.totalmem();
  const freeMemory = os.freemem();
  const usedMemory = totalMemory - freeMemory;
  const memoryUsage = (usedMemory / totalMemory) * 100;
  return Number(memoryUsage.toFixed(2));
}

function sendMetricToGrafana(metricName, metricValue, type, unit, attributes = {}) {
  const metric = {
    resourceMetrics: [
      {
        scopeMetrics: [
          {
            metrics: [
              {
                name: metricName,
                unit: unit,
                [type]: {
                  dataPoints: [
                    {
                      [Number.isInteger(metricValue) ? 'asInt' : 'asDouble']: metricValue,
                      timeUnixNano: Date.now() * 1000000,
                      attributes: Object.entries({ source: config.metrics.source, ...attributes }).map(([key, value]) => ({
                        key,
                        value: { stringValue: value },
                      })),
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  };

  if (type === 'sum') {
    metric.resourceMetrics[0].scopeMetrics[0].metrics[0][type].aggregationTemporality = 'AGGREGATION_TEMPORALITY_CUMULATIVE';
    metric.resourceMetrics[0].scopeMetrics[0].metrics[0][type].isMonotonic = true;
  }

  const body = JSON.stringify(metric);
  fetch(config.metrics.endpointUrl, {
    method: 'POST',
    body: body,
    headers: { Authorization: `Bearer ${config.metrics.accountId}:${config.metrics.apiKey}`, 'Content-Type': 'application/json' },
  })
    .then((response) => {
      if (!response.ok) {
        response.text().then((text) => {
          console.error(`Failed to push metrics data to Grafana: ${text}\n${body}`);
        });
      } else {
        console.log(`Pushed ${metricName}`);
      }
    })
    .catch((error) => {
      console.error('Error pushing metrics:', error);
    });
}

module.exports = { pizzaPurchase, recordAuthenticationAttempt, requestTracker };