import express from "express";
import { checkHealth } from "./health.service";
import { IDENTITY } from "../../identity";

const router = express.Router();

// A caller reads this wrapper's version from any JSON body of GET /health, so
// a check that throws still answers with it rather than through the error
// middleware, whose body names no version.
router.get("/", async (req, res) => {
  try {
    const health = await checkHealth();
    const statusCode = health.status === "healthy" ? 200 : 503;
    res.status(statusCode).json(health);
  } catch (error) {
    res.status(503).json({
      status: "unhealthy",
      timestamp: new Date().toISOString(),
      ...IDENTITY,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

export default router;
