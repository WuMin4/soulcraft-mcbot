import { EventEmitter } from "node:events";

export class EventHub extends EventEmitter {
  constructor() {
    super();
    this.history = [];
  }

  publish(message) {
    if (message.type === "event") {
      this.history.unshift(message.event);
      this.history.length = Math.min(this.history.length, 40);
    }
    this.emit("message", message);
  }
}
