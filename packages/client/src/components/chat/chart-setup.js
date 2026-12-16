// Runs inside a generated view's frame, right after Chart.js. Loaded as text, never as a module.
(() => {
  const { Chart } = window;
  const { defaults, overrides } = Chart;
  const styles = getComputedStyle(document.documentElement);
  const surface = "var(--background)";
  const seriesColor = (index) =>
    index < 8 ? `var(--chart-${index + 1})` : "var(--muted-foreground)";
  const isRound = (type) => type === "pie" || type === "doughnut" || type === "polarArea";

  // Canvas ignores CSS variables. Resolving them while painting also lets charts follow the theme.
  const resolveColor = (value) =>
    typeof value === "string"
      ? value.replace(/var\((--[\w-]+)\)/g, (_, name) => styles.getPropertyValue(name).trim())
      : value;
  for (const property of ["fillStyle", "strokeStyle"]) {
    const native = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, property);
    Object.defineProperty(CanvasRenderingContext2D.prototype, property, {
      ...native,
      set(value) {
        native.set.call(this, resolveColor(value));
      },
    });
  }
  const { addColorStop } = CanvasGradient.prototype;
  CanvasGradient.prototype.addColorStop = function (offset, color) {
    addColorStop.call(this, offset, resolveColor(color));
  };
  new MutationObserver(() => {
    for (const chart of Object.values(Chart.instances)) chart.draw();
  }).observe(document.documentElement, { attributes: true });

  defaults.font.family = styles.getPropertyValue("--font-interface");
  defaults.color = "var(--muted-foreground)";
  defaults.borderColor = "var(--border)";
  // Chart.js derives hover colors by parsing the base color, which a variable defeats.
  defaults.hoverBackgroundColor = (_context, options) => options.backgroundColor;
  defaults.hoverBorderColor = (_context, options) => options.borderColor;
  defaults.animation = matchMedia("(prefers-reduced-motion: reduce)").matches
    ? false
    : { ...defaults.animation, duration: 400 };
  defaults.aspectRatio = innerWidth < 480 ? 1.4 : 2;
  for (const type of ["pie", "doughnut", "polarArea", "radar"])
    overrides[type].aspectRatio = defaults.aspectRatio;

  defaults.set("scale", { border: { display: false } });
  defaults.set("scales.category", { grid: { display: false } });
  defaults.set("scales.radialLinear", { ticks: { backdropColor: "transparent" } });
  overrides.line.scales._index_.ticks = { maxRotation: 0, autoSkipPadding: 12 };
  defaults.set("elements", {
    arc: { borderColor: surface, borderWidth: 2 },
    bar: { borderRadius: 4 },
    line: { borderWidth: 2, borderCapStyle: "round", borderJoinStyle: "round" },
    point: { radius: 4, hoverRadius: 5, hitRadius: 12, borderWidth: 2, hoverBorderWidth: 2 },
  });
  defaults.set("datasets.bar", { maxBarThickness: 24 });
  overrides.line.interaction = { mode: "index", intersect: false };
  overrides.bar.interaction = { mode: "index", intersect: true };

  Object.assign(defaults.plugins.legend, {
    align: "start",
    display: ({ chart }) => isRound(chart.config.type) || chart.data.datasets.length > 1,
  });
  Object.assign(defaults.plugins.legend.labels, {
    usePointStyle: true,
    pointStyle: "circle",
    boxWidth: 8,
    boxHeight: 8,
  });
  Object.assign(defaults.plugins.tooltip, {
    backgroundColor: "var(--foreground)",
    titleColor: surface,
    bodyColor: surface,
    footerColor: surface,
    multiKeyBackground: "transparent",
    usePointStyle: true,
    boxPadding: 4,
    padding: 10,
  });
  defaults.plugins.colors.enabled = false;

  const paint = (chart, dataset, index) => {
    const type = dataset.type ?? chart.config.type;
    const unset = dataset.backgroundColor === undefined && dataset.borderColor === undefined;
    if (isRound(type)) {
      if (unset) dataset.backgroundColor = ({ dataIndex }) => seriesColor(dataIndex);
      return;
    }
    const color = seriesColor(index);
    if (type === "line" || type === "radar") {
      if (unset) {
        dataset.borderColor = color;
        dataset.backgroundColor = `color-mix(in srgb, ${color} 10%, transparent)`;
      }
      dataset.pointBackgroundColor ??= dataset.borderColor ?? dataset.backgroundColor;
      dataset.pointBorderColor ??= surface;
      // Past a dozen points markers only clutter the line; hovering still shows them.
      if (type === "line")
        dataset.pointRadius ??= ({ chart: { data } }) =>
          (data.labels?.length || dataset.data.length) > 12 ? 0 : 4;
      return;
    }
    if (!unset) return;
    dataset.backgroundColor = color;
    dataset.borderColor = surface;
    const { x, y } = chart.options.scales ?? {};
    if (type === "bar" && (x?.stacked || y?.stacked))
      dataset.borderWidth ??= chart.options.indexAxis === "y" ? { right: 2 } : { top: 2 };
  };
  Chart.register({
    id: "carmelTheme",
    beforeUpdate: (chart) =>
      chart.data.datasets.forEach((dataset, index) => paint(chart, dataset, index)),
  });
})();
