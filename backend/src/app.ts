import express, { type Request, type Response } from "express";

// Tutorial for express: https://dev.to/wizdomtek/typescript-express-building-robust-apis-with-nodejs-1fln
const app = express();

app.get("/", (req: Request, res: Response) => {
	res.send("Hello, TypeScript Express!");
});

app.get("/health", (req: Request, res: Response) => {
	res.json({ status: "ok" });
});

export default app;
