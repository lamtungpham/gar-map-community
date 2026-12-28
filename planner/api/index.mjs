// Vercel Serverless Function entrypoint for all /api/* routes (Node.js runtime on Fluid Compute).

import path from "node:path";
import { fileURLToPath } from "node:url";

import { createApiHandler } from "../src/apiHandler.mjs";
import { createStoreFromEnv } from "../src/store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "..", "data");

let _handler = null;

function getHandler() {
  if (!_handler) {
    const store = createStoreFromEnv({ dataDir: DATA_DIR, env: process.env });
    _handler = createApiHandler({ store, env: process.env });
  }
  return _handler;
}

async function dispatch(request) {
  try {
    return await getHandler()(request);
  } catch (err) {
    console.error(`[GarMap-API init error] ${err.message}`);
    return new Response(
      JSON.stringify({ error: "storage_unavailable", message: err.message }),
      {
        status: err.status || 503,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }
    );
  }
}

export async function GET(request) {
  return dispatch(request);
}

export async function POST(request) {
  return dispatch(request);
}

export async function DELETE(request) {
  return dispatch(request);
}
