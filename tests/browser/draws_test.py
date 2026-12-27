#!/usr/bin/env python3
"""
Browser tests for what the unit tests can't reach: how the page behaves when the date, game,
ticket or results change. Drives the real app at iPhone size, with the clock fixed at
Sunday, December 27, 2026, 11:00 AM in Manila. All numbers are made up.

    pip install playwright && python3 -m playwright install chromium
    python3 tests/browser/draws_test.py
"""
import datetime, functools, http.server, json, sys, threading, traceback
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
KEY, LEGACY, RESULTS = "pcso-lotto-checker-v3", "pcso-lotto-checker-v1", "pcso-lotto-results-v1"
S, T = "01-02-03-04-05-06", "07-08-09-10-11-12"
D19, D22, D24, D26, D29, D31 = (f"2026-12-{d}" for d in (19, 22, 24, 26, 29, 31))  # 6/42 draw days


class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


class App:
    def __init__(self, page):
        self.page, self.dialogs, self.answer, self.errors = page, [], True, []
        page.on("dialog", self._dialog)
        page.on("pageerror", lambda e: self.errors.append(str(e)))

    def _dialog(self, d):
        self.dialogs.append(d.message)
        d.accept() if self.answer else d.dismiss()

    def date(self, iso, blur=True):
        self.page.fill("#drawDate", iso)
        self.page.dispatch_event("#drawDate", "change")
        if blur:
            self.page.evaluate("document.activeElement.blur()")

    def game(self, name): self.page.get_by_role("button", name=name, exact=True).click()
    def put(self, row, text): self.page.locator(f'.cell[data-row="{row}"]').first.fill(text)
    def click(self, sel): self.page.click(sel)
    def shown(self, sel): return self.page.locator(sel).is_visible()
    def text(self, sel): return self.page.locator(sel).inner_text()
    @property
    def selected(self): return self.page.input_value("#drawDate")
    @property
    def status(self): return self.text("#status")

    def row(self, r):
        v = self.page.locator(f'.cell[data-row="{r}"]').evaluate_all("xs => xs.map(x => x.value)")
        return "-".join(x.zfill(2) for x in v) if any(v) else ""

    def store(self, key=KEY): return self.page.evaluate("k => JSON.parse(localStorage.getItem(k))", key)

    def paste(self, box, text, button):
        self.page.evaluate("b => document.querySelector(b).closest('details').open = true", box)
        self.page.fill(box, text)
        self.click(button)

    def ticket(self, text): self.paste("#ticketText", text, "#fillBets")
    def results(self, text): self.paste("#resultsText", text, "#saveResults")
    def jackpot(self): self.click("#compare"); return "JACKPOT" in self.text("#r0") + self.status
    def played(self, iso=D22, bet=S, win=S): self.date(iso); self.put(0, bet); win and self.put("w", win)


TESTS = []
def test(f): TESTS.append(f); return f


@test
def new_date_is_blank_in_every_game(a, new):
    for g in ("6/42", "6/45", "6/49", "6/55", "6/58"):
        a.game(g); a.played()
        a.date(D26)
        assert (a.row(0), a.row("w")) == ("", ""), g

@test
def compare_never_uses_another_dates_numbers(a, new):
    a.played(); assert a.jackpot()
    a.date(D26); assert "JACKPOT" not in a.status   # old message is gone
    assert not a.jackpot()

@test
def each_date_comes_back_after_reload(a, new):
    a.played(D22, S, S); a.date(D26); a.put(0, T); a.put("w", T)
    a.page.reload(); a.date(D22)
    assert (a.row(0), a.row("w")) == (S, S)
    a.date(D26); assert (a.row(0), a.row("w")) == (T, T)

@test
def saved_result_for_one_date_does_not_stay_for_the_next(a, new):
    a.results(f"Lotto 6/42 {S} 12/22/2026")
    assert (a.selected, a.row("w")) == (D22, S)
    a.date(D24); assert a.row("w") == ""

@test
def future_draw_starts_clean_and_unlocks_clean(a, new):
    a.played(); a.date(D29)
    assert a.row("w") == "" and a.page.locator(".winnum").first.is_disabled()
    a.put(0, T)
    a.page.clock.set_fixed_time(datetime.datetime.fromisoformat("2026-12-29T21:05:00+08:00"))
    a.page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
    assert not a.page.locator(".winnum").first.is_disabled()
    assert a.row("w") == "" and not a.jackpot()

@test
def tapping_a_saved_result_keeps_bets_where_they_are(a, new):
    a.played(D29, S, None); a.results(f"Lotto 6/42 {T} 12/26/2026")
    a.click("#savedList .savedItem")
    assert (a.selected, a.row(0), a.row("w")) == (D26, "", T)
    a.date(D29); assert a.row(0) == S

@test
def date_wheel_does_not_drop_undated_bets_on_the_way(a, new):
    a.put("w", S); a.put(0, S)                 # no auto date: winning numbers mean a past draw
    assert a.selected == ""
    for d in (D19, D22, D24): a.date(d, blur=False)
    assert (a.row(0), a.row("w")) == (S, S)
    assert list(a.store()["byGame"][0]["draws"]) == [D24]
    a.page.evaluate("document.activeElement.blur()")
    a.date(D26); assert a.row(0) == ""         # settled, so the next date is a new draw

@test
def undated_bets_never_replace_a_saved_draw(a, new):
    a.played(D29, S, None); a.date("")
    assert a.row(0) == ""
    a.put(0, T)
    assert a.selected == "" and "already have bets" in a.status
    a.date(D29); assert a.row(0) == S and "kept" in a.status
    a.date(""); assert a.row(0) == T

@test
def copy_and_move_bets(a, new):
    a.played(); a.date(D26)
    assert "Dec 22, 2026" in a.text("#copyBets") and a.shown("#moveBets")
    a.click("#copyBets")
    assert (a.row(0), a.row("w")) == (S, "") and not a.shown("#copyBox")
    a.date(D22); assert (a.row(0), a.row("w")) == (S, S)
    a.date(D24); a.click("#moveBets"); assert a.row(0) == S
    a.date(D22); assert (a.row(0), a.row("w")) == ("", S)

@test
def wrong_automatic_date_can_be_corrected(a, new):
    a.put(0, S); assert a.selected == D29
    a.date(D31); a.click("#moveBets")
    assert a.row(0) == S and list(a.store()["byGame"][0]["draws"]) == [D31]

@test
def saved_draws_list(a, new):
    a.played(); a.date(D26); a.put(0, T)
    a.click("#drawHistory summary")
    assert a.page.locator("#drawList .savedItem").count() == 2
    a.click(f'#drawList [data-date="{D22}"]'); assert a.row(0) == S
    a.click("#deleteDraws")
    assert not a.shown("#drawHistory") and a.row(0) == ""

@test
def switching_game_says_which_draw_is_shown(a, new):
    a.game("6/58"); a.played("2026-10-09"); a.game("6/42"); a.game("6/58")
    assert "Oct 9, 2026" in a.status and "already been held" in a.status
    assert "Oct 9, 2026" in a.page.locator(".drawContext").last.inner_text()

@test
def compare_waits_until_a_conflict_is_settled(a, new):
    a.played(D19); a.results(f"Lotto 6/42 {T} 12/19/2026")
    assert a.shown("#useSaved") and a.shown("#keepMine")
    assert not a.jackpot() and "Choose which one is correct" in a.status
    a.click("#useSaved")
    assert a.row("w") == T and not a.shown("#useSaved") and not a.jackpot() and "Best result: 0/6" in a.status

@test
def conflict_settled_with_my_numbers(a, new):
    a.played(D19); a.results(f"Lotto 6/42 {T} 12/19/2026"); a.click("#keepMine")
    assert a.store(RESULTS)["0"][D19] == [1, 2, 3, 4, 5, 6] and a.jackpot()

@test
def conflict_buttons_go_away(a, new):
    a.played(D19); a.results(f"Lotto 6/42 {T} 12/19/2026"); a.click("#newDraw")
    assert not a.shown("#useSaved") and not a.shown("#keepMine")

@test
def editing_after_compare_clears_the_outcome(a, new):
    a.played(); assert a.jackpot()
    a.page.locator('.cell[data-row="0"][data-j="5"]').fill("12")
    assert "JACKPOT" not in a.status + a.text("#r0")

@test
def ticket_goes_to_its_printed_date(a, new):
    a.played(D19); a.ticket(f"LOTTO 6/42\nDRAW 12/22/2026 TUE\nA. {T}")
    assert (a.selected, a.row(0), a.row("w")) == (D22, T, "")
    assert "Dec 22, 2026" in a.dialogs[-1]
    a.date(D19); assert (a.row(0), a.row("w")) == (S, S)

@test
def declining_a_ticket_changes_nothing(a, new):
    a.played(D19); before = a.store(); a.answer = False
    a.ticket(f"MEGA LOTTO 6/45\nDRAW 12/21/2026\nA. {T}"); assert a.store() == before
    a.ticket(f"LOTTO 6/42\nDRAW 12/22/2026\nA. {T}"); assert a.store() == before
    a.ticket(f"A. {T}"); assert a.store() == before and "Nothing was changed" in a.text("#ticketHint")

@test
def undated_ticket_for_another_game_does_not_use_its_old_date(a, new):
    a.game("6/58"); a.played("2026-10-09"); a.game("6/42")
    a.ticket(f"ULTRA LOTTO 6/58\nA. {T}")
    assert (a.selected, a.row(0)) == ("2026-12-27", T)
    a.date("2026-10-09"); assert a.row(0) == S

@test
def impossible_and_conflicting_results_are_not_saved(a, new):
    a.date(D19); a.results(f"Lotto 6/42 {S} 2/30/2026")
    assert not a.store(RESULTS) and "not a real date" in a.text("#resultsHint")
    a.results(f"Lotto 6/42 {S} 12/19/2026\nLotto 6/42 {T} 12/19/2026")
    assert not a.store(RESULTS) and "onflicting" in a.text("#resultsHint")

@test
def undated_result_waits_for_a_yes(a, new):
    a.date(D19); a.results(f"Lotto 6/42 {S}")
    assert not a.store(RESULTS) and a.row("w") == "" and "Dec 19, 2026" in a.text("#pendingList")
    a.click("#dropPending"); assert not a.store(RESULTS) and not a.shown("#pendingBox")
    a.click("#saveResults"); a.click("#savePending")
    assert a.store(RESULTS)["0"][D19] and a.row("w") == S and not a.shown("#pendingBox")

@test
def replacing_a_saved_result_waits_for_a_yes(a, new):
    a.results(f"Lotto 6/42 {S} 12/19/2026"); a.results(f"Lotto 6/42 {T} 12/19/2026")
    assert a.store(RESULTS)["0"][D19] == [1, 2, 3, 4, 5, 6] and "replaces the saved" in a.text("#pendingList")
    a.click("#savePending"); assert a.store(RESULTS)["0"][D19] == [7, 8, 9, 10, 11, 12] and a.shown("#useSaved")

@test
def two_tabs_keep_each_others_data(a, new):
    b = new()
    a.results(f"Lotto 6/42 {S} 12/19/2026"); b.results(f"Lotto 6/42 {T} 12/22/2026")
    assert set(a.store(RESULTS)["0"]) == {D19, D22}
    a.date(D24); a.put(0, S); b.page.wait_for_timeout(200)
    b.date(D26); b.put(0, T); a.page.wait_for_timeout(200)
    assert set(a.store()["byGame"][0]["draws"]) >= {D24, D26}
    assert (a.selected, a.row(0)) == (D24, S)   # each tab stays on its own draw

@test
def clear_buttons_only_clear_what_they_say(a, new):
    a.played(); a.date(D26); a.put(0, T); a.click("#newDraw")
    assert "Dec 26, 2026" in a.dialogs[-1] and (a.selected, a.row(0)) == (D26, "")
    a.date(D22); assert (a.row(0), a.row("w")) == (S, S)
    a.click("#clearBets"); assert (a.row(0), a.row("w")) == ("", S)
    a.click("#clearAllGames"); assert (a.selected, a.row("w")) == ("", "")

@test
def backup_moves_every_draw(a, new):
    a.played(); a.date(D26); a.put(0, T)
    a.page.evaluate("document.querySelector('#backupFill').open = true"); a.click("#copyBackup")
    text = a.page.input_value("#backupText")
    a.click("#clearAllGames"); a.page.fill("#backupText", text); a.click("#restoreBackup")
    assert (a.selected, a.row(0)) == (D26, T)
    a.date(D22); assert (a.row(0), a.row("w")) == (S, S)

@test
def data_from_2_7_0_is_kept(a, new):
    six = lambda t: [str(int(x)) for x in t.split("-")]
    old = {"v": 2, "game": 0, "byGame": [{"date": D22, "bets": [six(S)], "wins": six(S)}, {"date": D29, "bets": [six(T)], "wins": six(T)}]}
    a.page.evaluate("([k, v]) => { localStorage.clear(); localStorage.setItem(k, JSON.stringify(v)); }", [LEGACY, old])
    a.page.reload()
    assert (a.selected, a.row(0), a.row("w")) == (D22, S, S)
    assert a.store()["byGame"][0]["draws"][D22]      # stored in the new form without any edit
    a.date(D26); a.put(0, T); a.page.reload(); a.date(D22)
    assert a.row(0) == S and a.store(LEGACY) == old
    a.game("6/45"); assert (a.row(0), a.row("w")) == (T, "")   # that draw has not been held

def legacy(a, iso, now=None):
    """Start from 2.7.0 data: bet and winning numbers S for one 6/42 draw."""
    six = [str(int(x)) for x in S.split("-")]
    old = {"v": 2, "game": 0, "byGame": [{"date": iso, "bets": [six], "wins": six}]}
    a.page.evaluate("([k, v]) => { localStorage.clear(); localStorage.setItem(k, JSON.stringify(v)); }", [LEGACY, old])
    if now: a.page.clock.set_fixed_time(datetime.datetime.fromisoformat(now))
    a.page.reload()

FAIL_WRITES = "k => { const f = Storage.prototype.setItem; Storage.prototype.setItem = function (x, v) { if (x === k) throw new DOMException('full', 'QuotaExceededError'); f.call(this, x, v); }; }"

@test
def old_winning_numbers_do_not_return_after_the_draw(a, new):
    legacy(a, D29); assert a.row("w") == ""
    a.page.clock.set_fixed_time(datetime.datetime.fromisoformat("2026-12-29T21:05:00+08:00")); a.page.reload()
    assert (a.row(0), a.row("w")) == (S, "") and not a.jackpot()

@test
def first_opened_after_the_draw_old_numbers_need_a_yes(a, new):
    legacy(a, D29, "2026-12-29T21:05:00+08:00")
    assert a.row("w") == S and a.shown("#confirmWins")
    assert not a.jackpot() and "older version" in a.status
    a.page.reload(); assert not a.jackpot()          # still not confirmed
    a.click("#confirmWins"); assert not a.shown("#confirmWins") and a.jackpot()
    a.page.reload(); assert a.jackpot()              # remembered

@test
def replacing_old_numbers_also_settles_it(a, new):
    legacy(a, D22); a.page.locator('.cell[data-row="w"][data-j="5"]').fill("9")
    assert a.shown("#confirmWins")                   # changing one number does not vouch for the other five
    a.put("w", T); assert not a.shown("#confirmWins"); a.click("#compare"); assert "Best result: 0/6" in a.status
    legacy(a, D22); a.results(f"Lotto 6/42 {S} 12/22/2026")
    assert not a.shown("#confirmWins") and a.jackpot()  # same as the saved official result

@test
def undated_old_numbers_stay_unconfirmed_when_the_bets_move(a, new):
    legacy(a, ""); a.date(D29)                       # the bets move to a future draw, the numbers stay undated
    assert (a.row(0), a.row("w")) == (S, "")
    a.date(""); a.date(D19); a.put(0, S)
    assert a.row("w") == S and a.shown("#confirmWins") and not a.jackpot()

@test
def undated_new_numbers_left_behind_need_a_yes(a, new):
    a.put("w", S); a.put(0, S); a.date(D29)          # typed in this version, then split the same way
    a.date(""); a.date(D19); a.put(0, S)
    assert a.shown("#confirmWins") and not a.jackpot()
    a.click("#confirmWins"); assert a.jackpot()

@test
def number_board_does_not_confirm_old_numbers(a, new):
    legacy(a, D22); a.click("#pickWin"); a.click("#pickerSave")
    assert a.shown("#confirmWins") and "confirm" in a.status and not a.jackpot()
    a.click("#pickWin"); a.click('.num[data-n="6"]'); a.click('.num[data-n="7"]'); a.click("#pickerSave")
    assert a.shown("#confirmWins")                   # five of the six are still the old ones
    a.page.reload(); a.click("#confirmWins"); a.click("#compare"); assert "Best result: 5/6" in a.status

@test
def migration_that_cannot_be_saved_says_so(a, new):
    a.page.add_init_script(f"({FAIL_WRITES})('{KEY}')"); legacy(a, D22)
    assert a.store() is None and "could NOT be saved" in a.status and not a.jackpot() and a.store(LEGACY)

@test
def ticket_with_unusable_date_needs_a_yes(a, new):
    for lines in ("DRAW 2/30/2026", "DRAW 12/19/2026\nDRAW 12/22/2026"):
        a.date(D19); before = a.store(); a.answer = False
        a.ticket(f"LOTTO 6/42\n{lines}\nA. {T}")
        assert "Dec 19, 2026" in a.dialogs[-1] and a.store() == before
    a.answer = True; a.click("#fillBets"); assert (a.selected, a.row(0)) == (D19, T)
    a.date(""); a.click("#fillBets"); assert a.row(0) == "" and "Nothing was saved" in a.text("#ticketHint")
    a.game("6/45"); a.click("#fillBets"); assert a.row(0) == "" and a.selected == ""

@test
def possible_purchase_date_needs_a_yes(a, new):
    a.answer = False; a.ticket(f"LOTTO 6/42\n12/22/2026\nA. {T}")
    assert "bought" in a.dialogs[-1] and a.row(0) == ""

def restore(a, text):
    a.page.evaluate("document.querySelector('#backupFill').open = true")
    a.page.fill("#backupText", text); a.click("#restoreBackup")

def backup(iso, nums, saved=None):
    six = [str(int(x)) for x in nums.split("-")]
    return json.dumps({"app": "DigitalRose Lotto Checker", "format": 2, "results": saved or {},
                       "state": {"v": 3, "game": 0, "byGame": [{"date": iso, "draws": {iso: {"bets": [six], "wins": six}}}]}})

@test
def restore_keeps_my_results_when_the_backup_differs(a, new):
    a.results(f"Lotto 6/42 {S} 12/19/2026")
    restore(a, backup(D19, T, {"0": {D19: [7, 8, 9, 10, 11, 12], D22: [1, 2, 3, 4, 5, 9]}}))
    assert a.store(RESULTS)["0"] == {D22: [1, 2, 3, 4, 5, 9], D19: [1, 2, 3, 4, 5, 6]}
    assert a.shown("#pendingBox") and "replaces the saved" in a.text("#pendingList") and a.row(0) == T
    assert not a.jackpot()
    a.click("#savePending"); assert a.store(RESULTS)["0"][D19] == [7, 8, 9, 10, 11, 12] and a.jackpot()

@test
def failed_restore_changes_nothing_and_keeps_the_text(a, new):
    a.date(D19); a.put(0, S); before = a.store()
    for key in (KEY, RESULTS):
        a.page.evaluate(FAIL_WRITES, key)
        restore(a, backup(D22, T, {"0": {D22: [1, 2, 3, 4, 5, 6]}}))
        assert "could NOT be used" in a.status and a.page.input_value("#backupText")
        assert (a.selected, a.row(0)) == (D19, S)
        assert a.store() == before and not a.store(RESULTS)
        a.page.reload()

@test
def results_that_cannot_be_stored_are_reported(a, new):
    a.date(D19); a.page.evaluate(FAIL_WRITES, RESULTS); a.results(f"Lotto 6/42 {S} 12/19/2026")
    assert "NOT saved" in a.status and a.row("w") == "" and a.page.input_value("#resultsText")

@test
def fits_a_small_phone(a, new):
    a.played(); a.date(D26); a.page.set_viewport_size({"width": 320, "height": 640})
    assert a.page.evaluate("document.documentElement.scrollWidth") == 320
    assert a.page.evaluate("(t => t.scrollWidth <= t.clientWidth)(document.querySelector('.tabrow'))")


def main():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=str(ROOT)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    failed = 0
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for t in TESTS:
            ctx = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True,
                                      timezone_id="Asia/Manila", locale="en-US", service_workers="block")
            ctx.set_default_timeout(5000)
            apps = []
            def new():
                page = ctx.new_page()
                page.clock.set_fixed_time(datetime.datetime.fromisoformat("2026-12-27T11:00:00+08:00"))
                apps.append(App(page))
                page.goto(f"http://127.0.0.1:{server.server_address[1]}/")
                page.locator(".cell").first.wait_for()
                return apps[-1]
            try:
                t(new(), new)
                errors = [e for a in apps for e in a.errors]
                assert not errors, errors
                print("ok  ", t.__name__)
            except Exception:
                failed += 1
                print("FAIL", t.__name__)
                traceback.print_exc()
                print("     status:", apps[0].status)
            ctx.close()
        browser.close()
    print(f"{len(TESTS) - failed} passed, {failed} failed")
    sys.exit(bool(failed))


if __name__ == "__main__":
    main()
