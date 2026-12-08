import Homey from "homey";
import { registerFlow } from "./src/flow";

class DraziceApp extends Homey.App {
  async onInit(): Promise<void> {
    registerFlow(this.homey);
  }
}
export = DraziceApp;
