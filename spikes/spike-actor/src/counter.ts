import { StatefulActor } from "@telnyx/edge-runtime";

export class Counter extends StatefulActor {
  async increment(): Promise<{ count: number }> {
    const count = ((await this.ctx.storage.get<number>("count")) ?? 0) + 1;
    await this.ctx.storage.put("count", count);
    return { count };
  }

  async get(): Promise<{ count: number }> {
    return { count: (await this.ctx.storage.get<number>("count")) ?? 0 };
  }
}
