(** Generates [src/model/footprints.generated.ts] from every [.kicad_mod] in [footprints/fab/].
Ids and notes are derived. Run [npm run footprints], output is committed so OCaml isn't needed. *)

let dir = "../footprints/fab/"

(** Ids: filename with non-identifier chars as [_], runs collapsed, [_] before a leading digit.
Aliases replace the derived id for parts the app already names, e.g. [SW_SPDT]. *)
let aliases =
  [ ("Switch_Slide_RightAngle_CnK_AYZ0102AGRLC_7.2x3mm", "SW_SPDT");
    ("Button_CnK_PTS636.0_6x3.5mm", "SW_PUSH");
    ("Battery-Holder_Coin-Cell_CR2032_Linx_BAT-HLD-001", "BAT_COIN_20") ]

let is_ident_char c =
  (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c = '_'

let derive_id (stem : string) : string =
  let b = Buffer.create (String.length stem) in
  String.iter
    (fun c ->
      if is_ident_char c && c <> '_' then Buffer.add_char b c
      else if Buffer.length b > 0 && Buffer.nth b (Buffer.length b - 1) <> '_' then
        Buffer.add_char b '_')
    stem;
  let s = Buffer.contents b in
  let n = String.length s in
  let s = if n > 0 && s.[n - 1] = '_' then String.sub s 0 (n - 1) else s in
  if s = "" then "part"
  else if s.[0] >= '0' && s.[0] <= '9' then "_" ^ s
  else s

let id_of (stem : string) : string =
  match List.assoc_opt stem aliases with Some a -> a | None -> derive_id stem

(** Notes: palette text from [descr], else [tags], else the filename, with URLs stripped *)

let collapse_ws (s : string) : string =
  let b = Buffer.create (String.length s) in
  let space = ref true in
  String.iter
    (fun c ->
      let c = if c = '\n' || c = '\r' || c = '\t' then ' ' else c in
      if c = ' ' then (if not !space then Buffer.add_char b ' ');
      if c <> ' ' then Buffer.add_char b c;
      space := c = ' ')
    s;
  let s = Buffer.contents b in
  let n = String.length s in
  if n > 0 && s.[n - 1] = ' ' then String.sub s 0 (n - 1) else s

let starts_with prefix s =
  String.length s >= String.length prefix && String.sub s 0 (String.length prefix) = prefix

(** A word is a URL after any leading bracket or quote, e.g. "(http://…)" in a FabLib descr *)
let is_url (w : string) : bool =
  let i = ref 0 in
  while
    !i < String.length w
    && match w.[!i] with '(' | '[' | '<' | '"' | '\'' -> true | _ -> false
  do
    incr i
  done;
  let w = String.sub w !i (String.length w - !i) in
  starts_with "http://" w || starts_with "https://" w

let strip_urls (s : string) : string =
  String.split_on_char ' ' s |> List.filter (fun w -> not (is_url w)) |> String.concat " "

(** Strip punctuation left behind when a URL is removed mid-sentence *)
let tidy (s : string) : string =
  let n = ref (String.length s) in
  while !n > 0 && (match s.[!n - 1] with ' ' | ',' | ';' | ':' | '-' | '(' -> true | _ -> false) do
    decr n
  done;
  let s = String.sub s 0 !n in
  let i = ref 0 in
  while !i < String.length s && s.[!i] = ' ' do incr i done;
  String.sub s !i (String.length s - !i)

(** Filename as words. Only [_] becomes a space, hyphens stay ("Coin-Cell") *)
let humanise (stem : string) : string =
  String.map (fun c -> if c = '_' then ' ' else c) stem |> collapse_ws

let note_of (stem : string) (top : Kicad.sexp list) : string =
  let field name =
    match Kicad.named top name with v :: _ -> collapse_ws (Kicad.text v) | [] -> ""
  in
  let descr = tidy (collapse_ws (strip_urls (field "descr"))) in
  let tags = tidy (field "tags") in
  if descr <> "" then descr else if tags <> "" then tags else humanise stem

(** {1 Emission} *)

let quote s =
  let b = Buffer.create (String.length s + 2) in
  Buffer.add_char b '"';
  String.iter
    (fun c ->
      match c with
      | '"' -> Buffer.add_string b "\\\""
      | '\\' -> Buffer.add_string b "\\\\"
      | '\n' -> Buffer.add_string b "\\n"
      | '\r' -> Buffer.add_string b "\\r"
      | '\t' -> Buffer.add_string b "\\t"
      | c -> Buffer.add_char b c)
    s;
  Buffer.add_char b '"';
  Buffer.contents b

(** Notes also land in doc comments, so a star-slash in a blurb has to be escaped *)
let comment_safe (s : string) : string =
  let b = Buffer.create (String.length s) in
  String.iteri
    (fun i c ->
      if c = '/' && i > 0 && s.[i - 1] = '*' then Buffer.add_string b " /" else Buffer.add_char b c)
    s;
  Buffer.contents b

(** Parts with 2 or 3 terminals go in [footprints.generated.ts], the rest in the lazy rest file *)

let is_terminal (name, (p : Kicad.pad)) =
  let copper = List.exists (fun l -> l = "F.Cu" || l = "B.Cu") p.layers in
  let suffix_of_unnamed =
    String.length name > 1 && name.[0] = '_'
    && String.for_all (fun c -> c >= '0' && c <= '9') (String.sub name 1 (String.length name - 1))
  in
  copper && name <> "" && not suffix_of_unnamed

let max_in_series = 3

let placeable (pads : Kicad.footprint) =
  let n = List.length (List.filter is_terminal pads) in
  n >= 2 && n <= max_in_series

type entry = { file : string; id : string; note : string; pads : Kicad.footprint }

let emit_pad (name, (p : Kicad.pad)) =
  let x, y = p.pos in
  Printf.printf "  %s: {\n" (quote name);
  Printf.printf "    shape: %s,\n" (quote p.shape);
  Printf.printf "    pos: [%s, %s],\n" (Kicad.fmt x) (Kicad.fmt y);
  Printf.printf "    layers: [%s],\n" (String.concat ", " (List.map quote p.layers));
  Printf.printf "    index: %d,\n" p.index;
  (match p.drill with
   | Some d ->
       Printf.printf "    drill: { diameter: %s, start: %s, end: %s, plated: %b },\n"
         (Kicad.fmt d.diameter) (quote d.start_layer) (quote d.end_layer) d.plated
   | None -> ());
  print_string "  },\n"

let emit_component e =
  Printf.printf "\n/** %s — from `%s`. */\n" (comment_safe e.note) e.file;
  Printf.printf "export const %s: Footprint = {\n" e.id;
  List.iter emit_pad e.pads;
  print_string "};\n"

let emit_header () =
  print_string
    {|/**
 * Component library, generated from the vendored FabLib in footprints/fab/. Do not edit.
 * Holds parts placement() accepts, router and cut files resolve ids against this module only.
 */

/** A hole through the board, as opposed to a pad on it. */
export interface Drill {
  diameter: number;
  start: string;
  end: string;
  plated: boolean;
}

/** A terminal, or a mechanical hole if it has no copper layer */
export interface Pad {
  /** Outline as an SVG path in inches, about the pad origin */
  shape: string;
  /** Where that origin sits in the footprint, inches, y up. */
  pos: [number, number];
  layers: string[];
  /** The part's own pad number, 1-based. */
  index: number;
  drill?: Drill;
}

/** A part, as its pads. */
export type Footprint = Record<string, Pad>;

/** A library entry: the footprint plus what to call it. */
export interface Component {
  id: string;
  /** Description from the footprint file's descr or tags */
  note: string;
  footprint: Footprint;
}
|}

(** Preamble for the lazy half. Imports types from the eager module so there is one Component *)
let emit_rest_header () =
  print_string
    {|/**
 * Rest of the component library: parts with one terminal or four or more. Generated, do not edit.
 * Loaded by dynamic import. Router and cut files only see the eager half (footprints.generated.ts).
 */
import type { Component, Footprint } from "./footprints.generated.js";
|}

let emit_catalogue name doc library =
  Printf.printf "\n/** %s */\n" doc;
  Printf.printf "export const %s: Component[] = [\n" name;
  List.iter
    (fun e ->
      Printf.printf "  { id: %s, note: %s, footprint: %s },\n" (quote e.id) (quote e.note) e.id)
    library;
  print_string "];\n"

(** {1 The scan} *)

let ends_with suffix s =
  String.length s >= String.length suffix
  && String.sub s (String.length s - String.length suffix) (String.length suffix) = suffix

(** Every [.kicad_mod] in the directory in filename order, other files skipped *)
let scan () : entry list =
  let files = Sys.readdir dir in
  Array.sort compare files;
  let taken = Hashtbl.create 256 in
  Array.to_list files
  |> List.filter (ends_with ".kicad_mod")
  |> List.map (fun file ->
         let stem = Filename.remove_extension file in
         let src =
           let ic = open_in_bin (dir ^ file) in
           let len = in_channel_length ic in
           let s = really_input_string ic len in
           close_in ic;
           s
         in
         let top = match Kicad.parse src with Kicad.L items -> items | _ -> [] in
         (* suffix duplicate ids so a clash can't emit the same const twice *)
         let base = id_of stem in
         let id = ref base in
         let n = ref 1 in
         while Hashtbl.mem taken !id do
           incr n;
           id := Printf.sprintf "%s_%d" base !n
         done;
         Hashtbl.add taken !id ();
         { file; id = !id; note = note_of stem top; pads = Kicad.of_string src })
  |> List.sort (fun a b -> compare a.id b.id)

(** Emit one of the two modules, chosen by argv, so [build.sh] writes each through its own temp file *)
let () =
  let library = scan () in
  let placeable, rest = List.partition (fun e -> placeable e.pads) library in
  match if Array.length Sys.argv > 1 then Sys.argv.(1) else "" with
  | "rest" ->
      emit_rest_header ();
      List.iter emit_component rest;
      emit_catalogue "REST_COMPONENTS"
        "Parts the router will not place in series, by id" rest
  | _ ->
      emit_header ();
      List.iter emit_component placeable;
      emit_catalogue "COMPONENTS"
        "Parts a rail can take, by id, as decided by placement()"
        placeable
