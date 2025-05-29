import express, { type Request, type Response } from "express";

// Tutorial for express: https://dev.to/wizdomtek/typescript-express-building-robust-apis-with-nodejs-1fln
const app = express();
const port = process.env.PORT || 3000;

app.get("/", (req: Request, res: Response) => {
	res.send("Hello, TypeScript Express!");
});

app.listen(port, () => {
	console.log(`Server running at http://localhost:${port}`);
});
