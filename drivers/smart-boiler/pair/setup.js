(() => {
  const root = document.getElementById("boiler-setup");
  const element = (id) => root.querySelector(`#${id}`);
  const repair = root.dataset.repair === "true";
  const scan = element("scan");
  const select = element("devices");
  const connect = element("connect");
  const challenge = element("challenge");
  const pin = element("pin");
  const status = element("status");
  const intro = element("intro");
  let verifiedDevice;
  const say = (key) => {
    status.textContent = key ? Homey.__(key) : "";
  };
  const handleError = (error) => {
    status.textContent = error.message || Homey.__("error.transport");
  };
  const busy = (value) => {
    scan.disabled = value;
    select.disabled = value;
    connect.disabled = value || (!repair && !select.value);
  };
  Homey.setTitle(Homey.__(repair ? "pair.repair" : "pair.title"));
  intro.textContent = Homey.__(repair ? "pair.repair_intro" : "pair.intro");
  element("discovery").hidden = repair;
  busy(false);

  async function discover() {
    busy(true);
    say("pair.scanning");
    try {
      const candidates = await Homey.emit("scan");
      select.replaceChildren();
      for (const candidate of candidates) {
        const option = document.createElement("option");
        option.value = candidate.id;
        const marker = candidate.likely ? ` · ${Homey.__("pair.likely")}` : "";
        const address = candidate.id.match(/../g).join(":").toUpperCase();
        option.textContent = `${candidate.name} · ${address}${marker}`;
        select.append(option);
      }
      select.hidden = !candidates.length;
      say(candidates.length ? "" : "pair.empty");
    } catch (error) {
      handleError(error);
    } finally {
      busy(false);
    }
  }

  async function update() {
    if (!root.isConnected) return;
    try {
      const state = await Homey.emit("pair_status");
      const prompt = state.state === "pin";
      if (prompt && challenge.hidden) {
        challenge.hidden = false;
        pin.focus();
      } else if (!prompt) challenge.hidden = true;
      if (state.state === "done") {
        if (!repair) {
          verifiedDevice = state.result;
          await Homey.createDevice(verifiedDevice);
        }
        Homey.done();
      } else if (state.state === "error") {
        pin.value = "";
        say(`error.${state.code}`);
        busy(false);
      } else {
        if (!prompt) say("pair.working");
        else if (!status.textContent.startsWith(Homey.__("error.pin_invalid")))
          say("");
        setTimeout(update, 350);
      }
    } catch (error) {
      handleError(error);
      busy(false);
    }
  }
  scan.addEventListener("click", discover);
  connect.addEventListener("click", async () => {
    busy(true);
    say("pair.working");
    try {
      if (verifiedDevice) {
        await Homey.createDevice(verifiedDevice);
        Homey.done();
        return;
      }
      await Homey.emit("pair_start", select.value);
      await update();
    } catch (error) {
      handleError(error);
      busy(false);
    }
  });
  challenge.addEventListener("submit", async (event) => {
    event.preventDefault();
    const submitted = pin.value.trim();
    pin.value = "";
    try {
      await Homey.emit("pair_pin", submitted);
      challenge.hidden = true;
    } catch (error) {
      handleError(error);
    }
  });
  if (!repair) void discover();
})();
