import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { createM2PrintCutProject } from "../src/print-cut.js";
import { registerProjectTools } from "../src/projects.js";
import { updateXsSettings } from "../src/xs.js";

test("M2 SVG revisions use the observed Studio model code and 10W default", async () => {
  const dir = await mkdtemp(join(tmpdir(), "studio-project-test-"));
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const server = new McpServer({ name: "project-tests", version: "1" });
  const client = new Client({ name: "project-test-client", version: "1" });
  registerProjectTools(server);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const svgPath = join(dir, "fixture.svg");
    const projectPath = join(dir, "fixture.xcs");
    await writeFile(svgPath, '<svg width="20mm" height="10mm" viewBox="0 0 20 10"><rect width="20" height="10"/></svg>');
    const converted = await client.callTool({
      name: "studio_convert_svg_file",
      arguments: { svgPath, projectPath, machine: "M2", operation: "cut", powerPct: 10, speedMmS: 20, passes: 1 }
    });
    assert.ok(!converted.isError, JSON.stringify(converted));
    const document = JSON.parse(await readFile(projectPath, "utf8"));
    assert.equal(document.extId, "JS002");
    assert.equal(document.device.power, 10);

    const modulePath = join(dir, "module.xcs");
    const withModule = (laserPowerW: number, path: string, machine = "M2", operation = "cut") => client.callTool({
      name: "studio_convert_svg_file",
      arguments: { svgPath, projectPath: path, machine, laserPowerW, operation, powerPct: 10, speedMmS: 20, passes: 1 }
    });
    const selected = await withModule(20, modulePath);
    assert.ok(!selected.isError, JSON.stringify(selected));
    assert.equal((selected.structuredContent as { laserPowerW: number }).laserPowerW, 20);
    const laserOf = (project: any) => {
      const { processingType, data } = project.device.data.value[0][1].displays.value[0][1];
      return data[processingType].parameter.customize.laser;
    };
    const moduleProject = JSON.parse(await readFile(modulePath, "utf8"));
    assert.equal(moduleProject.device.power, 20);
    assert.equal(laserOf(moduleProject), "laser_blue_20W");
    assert.equal(laserOf(document), undefined);
    for (const operation of ["score", "engrave"]) {
      const path = join(dir, `${operation}.xcs`);
      assert.ok(!(await withModule(20, path, "M2", operation)).isError);
      assert.equal(laserOf(JSON.parse(await readFile(path, "utf8"))), "laser_blue_20W");
    }
    // Modules whose Studio identifier is unknown are refused.
    for (const [power, machine] of [[40, "M2"], [3, "M2"], [15, "M2"], [10, "D1 Pro"]] as const) {
      const refused = await withModule(power, join(dir, "refused.xcs"), machine);
      assert.equal(refused.isError, true);
      assert.match(JSON.stringify(refused.content), /Cannot select a/);
    }

    const entry = document.device.data.value[0][1].displays.value[0][1];
    const custom = entry.data.VECTOR_CUTTING;
    entry.processingType = "INK_PRINT";
    entry.data = { INK_PRINT: custom };
    const printerPath = join(dir, "printer.xcs");
    await writeFile(printerPath, JSON.stringify(document));
    const rejected = await client.callTool({
      name: "studio_update_project_settings",
      arguments: {
        projectPath: printerPath,
        outputPath: join(dir, "printer_revision.xcs"),
        canvasId: document.canvasId,
        shapeIds: [document.canvas[0].displays[0].id],
        speedMmS: 12
      }
    });
    assert.equal(rejected.isError, true);
    assert.match(JSON.stringify(rejected.content), /custom laser/);
  } finally {
    await client.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("XS revisions reject stale processing bindings with no matching shape", async () => {
  const dir = await mkdtemp(join(tmpdir(), "studio-xs-test-"));
  try {
    const projectPath = join(dir, "stale.xs");
    const outputPath = join(dir, "revised.xs");
    const json = (value: unknown) => strToU8(JSON.stringify(value));
    await writeFile(projectPath, zipSync({
      ".format": strToU8("v2"),
      "project.json": json({
        __v2__: true, activeCanvasId: "canvas", activeDeviceId: "device",
        modules: { canvases: ["canvas"], devices: ["device"] }
      }),
      "canvases/canvas.json": json({ id: "canvas", title: "Test" }),
      "profiles.json": json({ profiles: { profile: { processingType: "VECTOR_CUTTING", values: { processHead: "LASER" } } } }),
      "devices/device-device.json": json({
        processing: { canvas: { activeMode: "laser", modes: { laser: { bindings: [
          { bindingId: "binding", baseProfileId: "profile", displayIds: ["missing"] }
        ] } } } }
      })
    }));
    await assert.rejects(updateXsSettings(projectPath, outputPath, "canvas", ["missing"], { speed: 5 }), /Unknown shape/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("print-and-cut projects use the selected M2 laser module", {
  skip: process.platform === "win32" && "The stand-in for the DXF converter is a shell script."
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "studio-print-cut-test-"));
  const previousPython = process.env.XTOOL_DXF_PYTHON;
  try {
    // Return one contour, so the test doesn't need Python with ezdxf.
    const converter = join(dir, "converter.sh");
    const contours = [{ closed: true, points: [[1, -1], [9, -1], [9, -9], [1, -9]] }];
    await writeFile(converter, `#!/bin/sh\necho '${JSON.stringify({ unitCode: 4, contours })}'\n`);
    await chmod(converter, 0o755);
    process.env.XTOOL_DXF_PYTHON = converter;
    // Only the PNG signature and size are read.
    const png = Buffer.alloc(33);
    Buffer.from("89504e470d0a1a0a", "hex").copy(png);
    png.write("IHDR", 12);
    png.writeUInt32BE(100, 16);
    png.writeUInt32BE(100, 20);
    await writeFile(join(dir, "board.png"), png);

    const create = async (name: string, laserPowerW?: number) => {
      const projectPath = join(dir, `${name}.xs`);
      const created = await createM2PrintCutProject(projectPath, [{
        name: "Board", pngPath: join(dir, "board.png"), dxfPath: join(dir, "board.dxf"),
        widthMm: 10, heightMm: 10, dxfTopLeftXMm: 0, dxfTopLeftYMm: 0
      }], 80, 12, 1, undefined, undefined, laserPowerW);
      const files = unzipSync(await readFile(projectPath));
      const json = (path: string) => JSON.parse(strFromU8(files[path]!));
      return [created.laserPowerW, json("devices/device-JS002-1.json").power, json("profiles.json").profiles["profile:laser-cut"].values.laser];
    };
    assert.deepEqual(await create("default"), [10, [10], "laser_blue_10W"]);
    assert.deepEqual(await create("selected", 20), [20, [20], "laser_blue_20W"]);
    await assert.rejects(create("refused", 40), /Cannot select a 40W laser module/);
  } finally {
    if (previousPython === undefined) delete process.env.XTOOL_DXF_PYTHON;
    else process.env.XTOOL_DXF_PYTHON = previousPython;
    await rm(dir, { recursive: true, force: true });
  }
});
