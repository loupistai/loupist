import { listingExchange } from "./listingExchange";

it("maps a stored Korean board id to the venue label and keeps the country", () => {
  expect(listingExchange({ ticker: "005290", exchange: "kosdaq" }, "en")).toMatchObject({
    exchange: "KOSDAQ SE",
    country: "South Korea",
  });
  expect(listingExchange({ exchange: "KOSDAQ" }, "en").exchange).toBe("KOSDAQ SE");
  expect(listingExchange({ exchange: "kospi" }, "en").exchange).toBe("Korea KOSPI SE");
  expect(listingExchange({ exchange: "konex" }, "ko").exchange).toBe("KONEX");
  expect(listingExchange({ exchange: "코스닥" }, "en").exchange).toBe("KOSDAQ SE");
  expect(listingExchange({ exchange: "kosdaq", exchangeName: "kosdaq" }, "en").exchange).toBe("KOSDAQ SE");
  expect(listingExchange({ exchange: "kosdaq", exchangeName: "Korea Exchange" }, "en").exchange).toBe("Korea Exchange");
  expect(listingExchange({ exchangeName: "kosdaq" }, "en").exchange).toBe("KOSDAQ SE");
});

it("keeps an OpenFIGI country listing and leaves other venues alone", () => {
  expect(listingExchange({ exchange: "KS", exchangeName: "South Korea" }, "ko").exchange).toBe("대한민국");
  expect(listingExchange({ exchange: "KS", exchangeName: "South Korea" }, "en").exchange).toBe("South Korea");
  expect(listingExchange({ exchange: "KQ", exchangeName: "KOSDAQ SE" }, "en").exchange).toBe("KOSDAQ SE");
  expect(listingExchange({ exchange: "HK" }, "en").exchange).toBe("HK");
  expect(listingExchange({ exchange: "nyse" }, "en").exchange).toBe("nyse");
  expect(listingExchange({ ticker: "005290" }, "en").exchange).toBeNull();
});
