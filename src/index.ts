import { DateTime } from "luxon";
import { Elysia } from "elysia";
import cron, { Patterns } from "@elysiajs/cron";

type Times = [string, string, string, string, string, string];

type MawaqitJSON = {
  timezone: string;
  calendar: Array<Times[]> // [0;12[; -> [1;30~31]
  times: Times;
};

const prayers = ["Fajr", "Dhuhr", "Asr", "Maghrib", "Isha"] as const;
const timeCache: Map<string, [Times, string]> = new Map();

function getDateFromTime(time: string, timeZone: string, addDay = true) {
  const [hours, minutes] = time.split(":").map(it => Number(it));
  const dateTime = DateTime.fromObject({ hour: hours, minute: minutes }, { zone: timeZone });
  if(dateTime.invalidReason !== null) throw new Error(dateTime.invalidReason + "\n" + dateTime.invalidExplanation);
  if(addDay && dateTime.diff(DateTime.now().setZone(timeZone)).as("seconds") < 0) {
    return dateTime.plus({ days: 1 });
  }
  return dateTime;
}

async function getTimesMosquee(mosquee: string): Promise<DateTime[]> {
  const [cachedTimes, cachedTimeZone] = timeCache.get(mosquee) ?? [undefined];
  if(cachedTimes !== undefined) return cachedTimes.map(it => getDateFromTime(it, cachedTimeZone, false));
  
  const res = await fetch(`https://mawaqit.net/fr/${mosquee}`)
    .then(it => {
      if(!it.ok) { throw new Error(`Invalid mosquee: "${it.url}"`) } else { return it.text() } 
    })
    .catch(_ => _);
  
  if(typeof res !== "string") {
    throw res;
  }

  const currDate = DateTime.now();
  const rawJSON = /let confData = (.+);/gm.exec(res)?.[1];
  if(rawJSON === undefined)
    throw new Error("An error occured while parsing");
  const json = JSON.parse(rawJSON) as MawaqitJSON;
  const timezone = json.timezone;
  let times = json.calendar[currDate.month - 1][currDate.day];
  if(getDateFromTime(times[5], timezone, false).diffNow().as('seconds') < 0) {
    const tmrw = currDate.plus({ days: 1 });
    times = json.calendar[tmrw.month - 1][tmrw.day];
  }
  
  timeCache.set(mosquee, [times, timezone]);
  return (times as Times).map(it => getDateFromTime(it, timezone, false));
}

async function getTimesMosqueeAsObject(mosquee: string): Promise<Record<string, string>> {
  const times = await getTimesMosquee(mosquee);
  const result: Record<string, string> = {};
  prayers.forEach((prayer, i) => {
    result[prayer] = times[i > 0 ? i + 1 : i].toISO()!;
  });
  return result;
}

async function getNextPrayer(mosquee: string, allowRecusion = true): Promise<[string, DateTime]> {
  const currentDate = DateTime.now();
  const times = await getTimesMosquee(mosquee);
  
  const sorted = prayers
    .map((prayer, i) => [prayer, times[i > 0 ? i + 1 : i]] as [string, DateTime])
    .sort((a, b) => a[1].toMillis() - b[1].toMillis());
  
  const index = sorted.findIndex(it => it[1] >= currentDate);

  if(index === -1) {
    if(allowRecusion) {
      timeCache.delete(mosquee);
      return getNextPrayer(mosquee, false);
    }
    return sorted[0];
  }
  
  return sorted[index];
}

async function getNextPrayerFormatted(mosquee: string, relative: boolean, userTimeZone?: string): Promise<Record<string, string>> {
  let [nextPrayer, date] = await getNextPrayer(mosquee);
  
  if(relative) {
    let timeLeft = date.diff(DateTime.now().setZone(userTimeZone ?? "local"), ["hour", "minute"]).mapUnits(n => Math.floor(n));
    if(timeLeft.hours < 0) {
      timeCache.delete(mosquee);
      [nextPrayer, date] = await getNextPrayer(mosquee);
      timeLeft = date.diff(DateTime.now().setZone(userTimeZone ?? "local"), ["hour", "minute"]).mapUnits(n => Math.floor(n));
    }

    const lessThanAnHour = timeLeft.hours === 0;
    if(lessThanAnHour && timeLeft.minutes === 0) {
      return { name: nextPrayer, message: `${nextPrayer} now` };
    }
    
    const unit = lessThanAnHour ? "min" : "hours";
    return { name: nextPrayer, message: `${nextPrayer} in ${lessThanAnHour ? "" : (timeLeft.hours + ":")}${(timeLeft.minutes < 10 ? "0" : "") + timeLeft.minutes} ${unit}` };
  }
  
  if(userTimeZone === undefined) return { name: nextPrayer, time: date.toISO()! };
  const newDate = date.setZone(userTimeZone);
  if(newDate.invalidReason !== null) {
    throw new Error(newDate.invalidReason + "\n" + newDate.invalidExplanation);
  }
  return { name: nextPrayer, time: newDate.toISO()! };
}

const app = new Elysia()
  .use(
    cron({
      name: "Clear cache",
      pattern: Patterns.EVERY_DAY_AT_MIDNIGHT,
      run() {
        timeCache.clear();
        console.info("Cache cleared");
      }
    })
  )
  .get("/", () => "Hello Elysia")
  .get("/times/:mosquee", async ({params: { mosquee }}) => await getTimesMosqueeAsObject(mosquee))
  .get("/nextPrayer/:mosquee", async ({params: { mosquee }, query}) => await getNextPrayerFormatted(mosquee, false, query["timeZone"]))
  .get("/nextPrayer/relative/:mosquee", async ({params: { mosquee }}) => await getNextPrayerFormatted(mosquee, true))
  .listen(3000);

console.log(
  `🦊 Elysia is running at ${app.server?.hostname}:${app.server?.port}`
);

