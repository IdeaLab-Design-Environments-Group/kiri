(** Reads KiCad footprint pads (only pads) into inches with y up, outlines as SVG paths.
[np_thru_hole] pads are kept as mechanical holes with no copper layer. *)

type sexp = Atom of string | Str of string | L of sexp list

exception Parse_error of string

(** {1 The s-expression reader} *)

let parse (src : string) : sexp =
  let n = String.length src in
  let pos = ref 0 in
  let peek () = if !pos >= n then '\000' else src.[!pos] in
  let is_ws c = c = ' ' || c = '\t' || c = '\n' || c = '\r' in
  let skip_ws () = while !pos < n && is_ws (peek ()) do incr pos done in
  let rec expr () =
    skip_ws ();
    if !pos >= n then raise (Parse_error "unexpected end of input")
    else if peek () = '(' then list_ ()
    else atom ()
  and list_ () =
    incr pos;
    let items = ref [] in
    let rec loop () =
      skip_ws ();
      if !pos >= n then raise (Parse_error "unterminated list")
      else if peek () = ')' then incr pos
      else (
        items := expr () :: !items;
        loop ())
    in
    loop ();
    L (List.rev !items)
  and atom () =
    if peek () = '"' then string_ ()
    else begin
      let b = Buffer.create 16 in
      let rec loop () =
        if !pos >= n then ()
        else
          let c = peek () in
          if is_ws c || c = '(' || c = ')' || c = '"' then ()
          else if c = '\\' then begin
            incr pos;
            if !pos < n then (Buffer.add_char b src.[!pos]; incr pos);
            loop ()
          end
          else (Buffer.add_char b c; incr pos; loop ())
      in
      loop ();
      Atom (Buffer.contents b)
    end
  and string_ () =
    incr pos;
    let b = Buffer.create 16 in
    let rec loop () =
      if !pos >= n then raise (Parse_error "unterminated string literal")
      else
        let c = src.[!pos] in
        if c = '"' then incr pos
        else if c = '\\' then begin
          incr pos;
          if !pos < n then begin
            (match src.[!pos] with
             | 'r' -> Buffer.add_char b '\r'
             | 'n' -> Buffer.add_char b '\n'
             | 't' -> Buffer.add_char b '\t'
             | 'f' -> Buffer.add_char b '\012'
             | 'b' -> Buffer.add_char b '\b'
             | c -> Buffer.add_char b c);
            incr pos
          end;
          loop ()
        end
        else (Buffer.add_char b c; incr pos; loop ())
    in
    loop ();
    Str (Buffer.contents b)
  in
  let e = expr () in
  skip_ws ();
  e

let text = function Atom a -> a | Str s -> s | L _ -> ""
let num s = try float_of_string (text s) with _ -> 0.

(** Args of the direct child headed by [name], e.g. [(at 1 2)] gives [1; 2]. Missing reads as empty *)
let named (items : sexp list) (name : string) : sexp list =
  let rec find = function
    | [] -> []
    | L (h :: tail) :: _ when text h = name -> tail
    | _ :: rest -> find rest
  in
  find items

let child (items : sexp list) (name : string) : sexp list option =
  let rec find = function
    | [] -> None
    | (L (h :: _) as e) :: _ when text h = name -> (match e with L l -> Some l | _ -> None)
    | _ :: rest -> find rest
  in
  find items

(** Pad outlines: each shape becomes closed polylines in inches about the pad origin *)

type poly = (float * float) list

let rectangle w h : poly list =
  [ [ (-.w /. 2., h /. 2.); (w /. 2., h /. 2.); (w /. 2., -.h /. 2.);
      (-.w /. 2., -.h /. 2.); (-.w /. 2., h /. 2.) ] ]

let circle r : poly list =
  let n = 180 in
  let pts =
    List.init n (fun i ->
        let theta = Float.pi *. 2. /. float_of_int n *. float_of_int i in
        (r *. cos theta, r *. sin theta))
  in
  [ pts @ [ List.hd pts ] ]

(** Rounded rectangle, corner radius [rratio] of the shorter side. [1.] gives an oval *)
let round_rect w h rratio : poly list =
  let per_corner = 10 in
  let radius = Float.min w h *. rratio /. 2. in
  let corner (cx, cy) f =
    List.init per_corner (fun i ->
        let angle = Float.pi /. 2. *. float_of_int i /. float_of_int (per_corner - 1) in
        f cx cy radius angle)
  in
  let tl = (-.w /. 2. +. radius, -.h /. 2. +. radius) in
  let tr = (w /. 2. -. radius, -.h /. 2. +. radius) in
  let br = (w /. 2. -. radius, h /. 2. -. radius) in
  let bl = (-.w /. 2. +. radius, h /. 2. -. radius) in
  let pts =
    corner tl (fun cx cy r a -> (cx -. r *. cos a, cy -. r *. sin a))
    @ corner tr (fun cx cy r a -> (cx +. r *. sin a, cy -. r *. cos a))
    @ corner br (fun cx cy r a -> (cx +. r *. cos a, cy +. r *. sin a))
    @ corner bl (fun cx cy r a -> (cx -. r *. sin a, cy +. r *. cos a))
  in
  [ pts @ [ List.hd pts ] ]

let rotate_shape (shape : poly list) (deg : float) : poly list =
  if deg = 0. then shape
  else
    let d = deg /. 180. *. Float.pi in
    List.map
      (List.map (fun (x, y) -> ((x *. cos d) -. (y *. sin d), (y *. cos d) +. (x *. sin d))))
      shape

(** {1 Emission} *)

(** Shortest text that round-trips the double, so the generated file stays diff-stable *)
let fmt (v : float) : string =
  let v = if v = 0. then 0. else v in
  let rec try_prec p =
    if p > 17 then Printf.sprintf "%.17g" v
    else
      let s = Printf.sprintf "%.*g" p v in
      if float_of_string s = v then s else try_prec (p + 1)
  in
  try_prec 1

let path_d (shape : poly list) : string =
  let b = Buffer.create 128 in
  List.iter
    (fun poly ->
      List.iteri
        (fun i (x, y) ->
          Buffer.add_string b (Printf.sprintf "%s %s %s " (if i = 0 then "M" else "L") (fmt x) (fmt y)))
        poly)
    shape;
  Buffer.contents b

(** {1 The representation} *)

type drill = { diameter : float; start_layer : string; end_layer : string; plated : bool }

type pad = {
  shape : string;  (** the outline as an SVG path, inches, about the pad's own origin *)
  pos : float * float;  (** where that origin sits in the footprint, inches, y up *)
  layers : string list;
  index : int;  (** order of first appearance, 1-based, a stable id for a pad name *)
  drill : drill option;
}

type footprint = (string * pad) list

let scale = 1. /. 25.4

(** [*.Cu] expands to both real copper layers *)
let convert_layers (layers : string list) : string list =
  List.concat_map
    (fun l ->
      match String.index_opt l '.' with
      | Some i when String.sub l 0 i = "*" ->
          let suffix = String.sub l (i + 1) (String.length l - i - 1) in
          [ "F." ^ suffix; "B." ^ suffix ]
      | _ -> [ l ])
    layers

let of_string (src : string) : footprint =
  let top = match parse src with L items -> items | _ -> [] in
  (* repeated names (split pads, unnamed holes) keep the first and suffix the rest *)
  let acc : (string * pad list ref) list ref = ref [] in
  let push name p =
    match List.assoc_opt name !acc with
    | Some l -> l := p :: !l
    | None -> acc := !acc @ [ (name, ref [ p ]) ]
  in
  List.iter
    (fun line ->
      match line with
      | L (head :: name_s :: kind_s :: shape_s :: _) when text head = "pad" ->
          let items = match line with L l -> l | _ -> [] in
          let kind = text kind_s in
          if kind = "smd" || kind = "thru_hole" || kind = "np_thru_hole" then begin
            let name = text name_s in
            let at_raw = named items "at" in
            let at =
              match at_raw with
              | x :: y :: _ -> (num x *. scale, -.(num y *. scale))
              | _ -> (0., 0.)
            in
            let rotate = match at_raw with _ :: _ :: r :: _ -> num r | _ -> 0. in
            (* A mechanical hole carries no copper, which is what marks it as not a terminal. *)
            let layers =
              if kind = "np_thru_hole" then [ "outline"; "Thru.Hole" ]
              else convert_layers (List.map text (named items "layers"))
            in
            let size = List.map (fun s -> num s *. scale) (named items "size") in
            let w = match size with w :: _ -> w | [] -> 0. in
            let h = match size with _ :: h :: _ -> h | _ -> w in
            let geometry =
              match text shape_s with
              | "rect" -> rectangle w h
              | "roundrect" ->
                  let ratio = match named items "roundrect_rratio" with r :: _ -> num r | [] -> 0. in
                  round_rect w h ratio
              | "circle" -> circle (w /. 2.)
              | "oval" -> round_rect w h 1.
              | "custom" -> (
                  (* The outline lives in the first primitive's polygon point list. *)
                  match child items "primitives" with
                  | Some (_ :: L prim :: _) -> (
                      match child prim "pts" with
                      | Some (_ :: pts) ->
                          [ List.filter_map
                              (function
                                | L (_ :: x :: y :: _) -> Some (num x *. scale, -.(num y *. scale))
                                | _ -> None)
                              pts ]
                      | _ -> [])
                  | _ -> [])
              | other ->
                  prerr_endline ("kicad: unhandled pad shape " ^ other);
                  []
            in
            let geometry = rotate_shape geometry rotate in
            let drill_line = child items "drill" in
            let drill =
              match drill_line with
              | Some (_ :: d :: _) when text d <> "oval" && float_of_string_opt (text d) <> None ->
                  Some
                    { diameter = num d *. scale; start_layer = "F.Cu"; end_layer = "B.Cu"; plated = true }
              | _ -> None
            in
            (* an oval drill is a slot, emitted as its own cut outline *)
            (match drill_line with
             | Some (_ :: d :: w_s :: h_s :: _) when text d = "oval" ->
                 let slot = rotate_shape (round_rect (num w_s *. scale) (num h_s *. scale) 1.) rotate in
                 push (name ^ "_plated_cut")
                   { shape = path_d slot; pos = at; layers = [ "outline"; "Thru.Hole" ]; index = 0; drill = None }
             | _ -> ());
            push name { shape = path_d geometry; pos = at; layers; index = 0; drill }
          end
      | _ -> ())
    top;
  (* Flatten, suffixing repeats, and number the pads in the order they were first seen. *)
  let out = ref [] in
  List.iter
    (fun (name, pads) ->
      match List.rev !pads with
      | [ single ] -> out := (name, single) :: !out
      | many ->
          List.iteri
            (fun i p -> out := ((if i = 0 then name else Printf.sprintf "%s_%d" name i), p) :: !out)
            many)
    !acc;
  (* numbered pads in pin order, then unnamed ones in declaration order, so [index] is consistent *)
  let ordered =
    List.rev !out
    |> List.mapi (fun i named -> (i, named))
    |> List.stable_sort (fun (i, (a, _)) (j, (b, _)) ->
           match (int_of_string_opt a, int_of_string_opt b) with
           | Some x, Some y -> compare x y
           | Some _, None -> -1
           | None, Some _ -> 1
           | None, None -> compare i j)
    |> List.map snd
  in
  List.mapi (fun i (name, p) -> (name, { p with index = i + 1 })) ordered

let of_file (path : string) : footprint =
  let ic = open_in_bin path in
  let len = in_channel_length ic in
  let s = really_input_string ic len in
  close_in ic;
  of_string s
