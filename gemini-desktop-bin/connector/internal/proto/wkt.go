package proto

import (
	"fmt"
	"sort"
	"time"
)

// Timestamp represents google.protobuf.Timestamp.
type Timestamp struct {
	Seconds int64
	Nanos   int32
}

func TimestampFromTime(t time.Time) *Timestamp {
	if t.IsZero() {
		return &Timestamp{}
	}
	return &Timestamp{Seconds: t.Unix(), Nanos: int32(t.Nanosecond())}
}

func (t *Timestamp) AsTime() time.Time {
	if t == nil {
		return time.Time{}
	}
	return time.Unix(t.Seconds, int64(t.Nanos)).UTC()
}

func (t *Timestamp) MarshalPB() ([]byte, error) {
	if t == nil {
		return nil, nil
	}
	e := NewEncoder(16)
	e.AppendInt64(1, t.Seconds)
	e.AppendInt32(2, t.Nanos)
	return e.Bytes(), nil
}

func (t *Timestamp) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			t.Seconds, err = d.ReadInt64()
		case 2:
			t.Nanos, err = d.ReadInt32()
		default:
			_, err = d.Skip(fn, wt)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// Empty represents google.protobuf.Empty.
type Empty struct{}

func (m *Empty) MarshalPB() ([]byte, error) { return nil, nil }

func (m *Empty) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		if _, err := d.Skip(fn, wt); err != nil {
			return err
		}
	}
	return nil
}

// ValueKind identifies the active value variant in Struct/RobinStruct.
type ValueKind uint8

const (
	ValueKindNone ValueKind = iota
	ValueKindNull
	ValueKindNumber
	ValueKindString
	ValueKindBool
	ValueKindStruct
	ValueKindList
	ValueKindImage
)

// Struct represents google.protobuf.Struct (map<string, Value> fields = 1).
type Struct struct {
	Fields map[string]*Value
}

// Value represents google.protobuf.Value.
type Value struct {
	Kind        ValueKind
	NumberValue float64
	StringValue string
	BoolValue   bool
	StructValue *Struct
	ListValue   *ListValue
}

// ListValue represents google.protobuf.ListValue.
type ListValue struct {
	Values []*Value
}

// StructFromMap converts a Go map[string]any to google.protobuf.Struct.
func StructFromMap(m map[string]any) (*Struct, error) {
	if m == nil {
		return nil, nil
	}
	fields := make(map[string]*Value, len(m))
	for k, v := range m {
		pv, err := ValueFromAny(v)
		if err != nil {
			return nil, fmt.Errorf("field %q: %w", k, err)
		}
		fields[k] = pv
	}
	return &Struct{Fields: fields}, nil
}

// ValueFromAny converts a Go value to google.protobuf.Value.
func ValueFromAny(v any) (*Value, error) {
	switch x := v.(type) {
	case nil:
		return &Value{Kind: ValueKindNull}, nil
	case bool:
		return &Value{Kind: ValueKindBool, BoolValue: x}, nil
	case int:
		return &Value{Kind: ValueKindNumber, NumberValue: float64(x)}, nil
	case int32:
		return &Value{Kind: ValueKindNumber, NumberValue: float64(x)}, nil
	case int64:
		return &Value{Kind: ValueKindNumber, NumberValue: float64(x)}, nil
	case uint:
		return &Value{Kind: ValueKindNumber, NumberValue: float64(x)}, nil
	case uint64:
		return &Value{Kind: ValueKindNumber, NumberValue: float64(x)}, nil
	case float32:
		return &Value{Kind: ValueKindNumber, NumberValue: float64(x)}, nil
	case float64:
		return &Value{Kind: ValueKindNumber, NumberValue: x}, nil
	case string:
		return &Value{Kind: ValueKindString, StringValue: x}, nil
	case []string:
		vals := make([]*Value, len(x))
		for i, item := range x {
			vals[i] = &Value{Kind: ValueKindString, StringValue: item}
		}
		return &Value{Kind: ValueKindList, ListValue: &ListValue{Values: vals}}, nil
	case []any:
		vals := make([]*Value, len(x))
		for i, item := range x {
			pv, err := ValueFromAny(item)
			if err != nil {
				return nil, fmt.Errorf("[%d]: %w", i, err)
			}
			vals[i] = pv
		}
		return &Value{Kind: ValueKindList, ListValue: &ListValue{Values: vals}}, nil
	case []map[string]any:
		vals := make([]*Value, len(x))
		for i, item := range x {
			st, err := StructFromMap(item)
			if err != nil {
				return nil, fmt.Errorf("[%d]: %w", i, err)
			}
			vals[i] = &Value{Kind: ValueKindStruct, StructValue: st}
		}
		return &Value{Kind: ValueKindList, ListValue: &ListValue{Values: vals}}, nil
	case map[string]any:
		st, err := StructFromMap(x)
		if err != nil {
			return nil, err
		}
		return &Value{Kind: ValueKindStruct, StructValue: st}, nil
	default:
		return nil, fmt.Errorf("unsupported value type %T", v)
	}
}

// AsMap converts a google.protobuf.Struct to map[string]any.
func (s *Struct) AsMap() map[string]any {
	if s == nil {
		return nil
	}
	out := make(map[string]any, len(s.Fields))
	for k, v := range s.Fields {
		out[k] = v.AsAny()
	}
	return out
}

// AsAny converts a google.protobuf.Value to a Go value.
func (v *Value) AsAny() any {
	if v == nil {
		return nil
	}
	switch v.Kind {
	case ValueKindNull, ValueKindNone:
		return nil
	case ValueKindNumber:
		return v.NumberValue
	case ValueKindString:
		return v.StringValue
	case ValueKindBool:
		return v.BoolValue
	case ValueKindStruct:
		return v.StructValue.AsMap()
	case ValueKindList:
		if v.ListValue == nil {
			return []any{}
		}
		out := make([]any, len(v.ListValue.Values))
		for i, elem := range v.ListValue.Values {
			out[i] = elem.AsAny()
		}
		return out
	default:
		return nil
	}
}

func (s *Struct) MarshalPB() ([]byte, error) {
	if s == nil {
		return nil, nil
	}
	keys := make([]string, 0, len(s.Fields))
	for k := range s.Fields {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	e := NewEncoder()
	for _, k := range keys {
		v := s.Fields[k]
		entry := NewEncoder()
		entry.AppendStringAlways(1, k)
		if v != nil {
			if err := entry.AppendMessage(2, v); err != nil {
				return nil, err
			}
		}
		e.AppendBytesAlways(1, entry.Bytes())
	}
	return e.Bytes(), nil
}

func (s *Struct) UnmarshalPB(b []byte) error {
	if s.Fields == nil {
		s.Fields = make(map[string]*Value)
	}
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		if fn != 1 {
			if _, err := d.Skip(fn, wt); err != nil {
				return err
			}
			continue
		}
		entryBytes, err := d.ReadBytesSlice()
		if err != nil {
			return err
		}
		var k string
		var val *Value
		ed := NewDecoder(entryBytes)
		for ed.More() {
			efn, ewt, err := ed.NextTag()
			if err != nil {
				return err
			}
			switch efn {
			case 1:
				k, err = ed.ReadString()
			case 2:
				val = &Value{}
				err = ed.ReadMessage(val)
			default:
				_, err = ed.Skip(efn, ewt)
			}
			if err != nil {
				return err
			}
		}
		s.Fields[k] = val
	}
	return nil
}

func (l *ListValue) MarshalPB() ([]byte, error) {
	if l == nil {
		return nil, nil
	}
	e := NewEncoder()
	for _, v := range l.Values {
		if v == nil {
			v = &Value{Kind: ValueKindNull}
		}
		if err := e.AppendMessage(1, v); err != nil {
			return nil, err
		}
	}
	return e.Bytes(), nil
}

func (l *ListValue) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		if fn != 1 {
			if _, err := d.Skip(fn, wt); err != nil {
				return err
			}
			continue
		}
		v := &Value{}
		if err := d.ReadMessage(v); err != nil {
			return err
		}
		l.Values = append(l.Values, v)
	}
	return nil
}

func (v *Value) MarshalPB() ([]byte, error) {
	if v == nil {
		return nil, nil
	}
	e := NewEncoder()
	switch v.Kind {
	case ValueKindNull:
		e.AppendInt32Always(1, 0)
	case ValueKindNumber:
		e.AppendFloat64Always(2, v.NumberValue)
	case ValueKindString:
		e.AppendStringAlways(3, v.StringValue)
	case ValueKindBool:
		e.AppendBoolAlways(4, v.BoolValue)
	case ValueKindStruct:
		st := v.StructValue
		if st == nil {
			st = &Struct{}
		}
		if err := e.AppendMessage(5, st); err != nil {
			return nil, err
		}
	case ValueKindList:
		lv := v.ListValue
		if lv == nil {
			lv = &ListValue{}
		}
		if err := e.AppendMessage(6, lv); err != nil {
			return nil, err
		}
	}
	return e.Bytes(), nil
}

func (v *Value) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			if _, err := d.ReadInt32(); err != nil {
				return err
			}
			v.Kind = ValueKindNull
		case 2:
			n, err := d.ReadFloat64()
			if err != nil {
				return err
			}
			v.Kind = ValueKindNumber
			v.NumberValue = n
		case 3:
			s, err := d.ReadString()
			if err != nil {
				return err
			}
			v.Kind = ValueKindString
			v.StringValue = s
		case 4:
			bv, err := d.ReadBool()
			if err != nil {
				return err
			}
			v.Kind = ValueKindBool
			v.BoolValue = bv
		case 5:
			st := &Struct{}
			if err := d.ReadMessage(st); err != nil {
				return err
			}
			v.Kind = ValueKindStruct
			v.StructValue = st
		case 6:
			lv := &ListValue{}
			if err := d.ReadMessage(lv); err != nil {
				return err
			}
			v.Kind = ValueKindList
			v.ListValue = lv
		default:
			if _, err := d.Skip(fn, wt); err != nil {
				return err
			}
		}
	}
	return nil
}

// RobinStruct represents beyond.Struct (learning/genai/beyond/proto/structure.proto):
// repeated Field fields = 1; (NOT map<string, Value>, wire-distinct from google.protobuf.Struct).
type RobinStruct struct {
	Fields []*RobinField
}

// RobinField represents beyond.Struct.Field.
type RobinField struct {
	Name  string
	Value *RobinValue
}

// RobinListValue represents beyond.ListValue.
type RobinListValue struct {
	Values []*RobinValue
}

// RobinBlob represents beyond.Blob (learning/genai/beyond/proto/types.proto):
// oneof data { string location = 1; bytes content = 3; } plus string reference_id = 4.
type RobinBlob struct {
	Location    string
	Content     []byte
	ReferenceID string
	Unknown     []byte
}

// RobinImage represents beyond.Image (learning/genai/beyond/proto/types.proto):
// int32 height_px = 3; int32 width_px = 4; beyond.Blob value = 5;.
type RobinImage struct {
	HeightPx int32
	WidthPx  int32
	Value    *RobinBlob
	Unknown  []byte
}

// RobinValue represents beyond.Value:
// oneof kind { NullValue=1; double number_value=2; string string_value=3; bool bool_value=4; Struct struct_value=5; ListValue list_value=6; Image image_value=7; }
// plus bool will_continue=9 (1.24.6 beyond/structure.proto)
type RobinValue struct {
	Kind         ValueKind
	NumberValue  float64
	StringValue  string
	BoolValue    bool
	StructValue  *RobinStruct
	ListValue    *RobinListValue
	ImageValue   *RobinImage
	WillContinue bool
	Unknown      []byte
}

// RobinStructFromMap converts a Go map[string]any to beyond.Struct (sorted by field name).
func RobinStructFromMap(m map[string]any) (*RobinStruct, error) {
	if m == nil {
		return nil, nil
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	fields := make([]*RobinField, 0, len(keys))
	for _, k := range keys {
		rv, err := RobinValueFromAny(m[k])
		if err != nil {
			return nil, fmt.Errorf("field %q: %w", k, err)
		}
		fields = append(fields, &RobinField{Name: k, Value: rv})
	}
	return &RobinStruct{Fields: fields}, nil
}

// RobinValueFromAny converts a Go value into beyond.Value.
func RobinValueFromAny(v any) (*RobinValue, error) {
	switch x := v.(type) {
	case nil:
		return &RobinValue{Kind: ValueKindNull}, nil
	case bool:
		return &RobinValue{Kind: ValueKindBool, BoolValue: x}, nil
	case int:
		return &RobinValue{Kind: ValueKindNumber, NumberValue: float64(x)}, nil
	case int32:
		return &RobinValue{Kind: ValueKindNumber, NumberValue: float64(x)}, nil
	case int64:
		return &RobinValue{Kind: ValueKindNumber, NumberValue: float64(x)}, nil
	case uint:
		return &RobinValue{Kind: ValueKindNumber, NumberValue: float64(x)}, nil
	case uint64:
		return &RobinValue{Kind: ValueKindNumber, NumberValue: float64(x)}, nil
	case float32:
		return &RobinValue{Kind: ValueKindNumber, NumberValue: float64(x)}, nil
	case float64:
		return &RobinValue{Kind: ValueKindNumber, NumberValue: x}, nil
	case string:
		return &RobinValue{Kind: ValueKindString, StringValue: x}, nil
	case []string:
		vals := make([]*RobinValue, len(x))
		for i, item := range x {
			vals[i] = &RobinValue{Kind: ValueKindString, StringValue: item}
		}
		return &RobinValue{Kind: ValueKindList, ListValue: &RobinListValue{Values: vals}}, nil
	case []any:
		vals := make([]*RobinValue, len(x))
		for i, item := range x {
			rv, err := RobinValueFromAny(item)
			if err != nil {
				return nil, fmt.Errorf("[%d]: %w", i, err)
			}
			vals[i] = rv
		}
		return &RobinValue{Kind: ValueKindList, ListValue: &RobinListValue{Values: vals}}, nil
	case []map[string]any:
		vals := make([]*RobinValue, len(x))
		for i, item := range x {
			rs, err := RobinStructFromMap(item)
			if err != nil {
				return nil, fmt.Errorf("[%d]: %w", i, err)
			}
			vals[i] = &RobinValue{Kind: ValueKindStruct, StructValue: rs}
		}
		return &RobinValue{Kind: ValueKindList, ListValue: &RobinListValue{Values: vals}}, nil
	case map[string]any:
		rs, err := RobinStructFromMap(x)
		if err != nil {
			return nil, err
		}
		return &RobinValue{Kind: ValueKindStruct, StructValue: rs}, nil
	case *RobinImage:
		if x == nil {
			return &RobinValue{Kind: ValueKindNull}, nil
		}
		return &RobinValue{Kind: ValueKindImage, ImageValue: x}, nil
	case RobinImage:
		cp := x
		return &RobinValue{Kind: ValueKindImage, ImageValue: &cp}, nil
	default:
		return nil, fmt.Errorf("unsupported value type %T", v)
	}
}

func (s *RobinStruct) AsMap() map[string]any {
	if s == nil {
		return nil
	}
	out := make(map[string]any, len(s.Fields))
	for _, f := range s.Fields {
		if f != nil {
			out[f.Name] = f.Value.AsAny()
		}
	}
	return out
}

func (v *RobinValue) AsAny() any {
	if v == nil {
		return nil
	}
	switch v.Kind {
	case ValueKindNull, ValueKindNone:
		return nil
	case ValueKindNumber:
		return v.NumberValue
	case ValueKindString:
		return v.StringValue
	case ValueKindBool:
		return v.BoolValue
	case ValueKindStruct:
		return v.StructValue.AsMap()
	case ValueKindList:
		if v.ListValue == nil {
			return []any{}
		}
		out := make([]any, len(v.ListValue.Values))
		for i, elem := range v.ListValue.Values {
			out[i] = elem.AsAny()
		}
		return out
	case ValueKindImage:
		return v.ImageValue
	default:
		return nil
	}
}

func (s *RobinStruct) MarshalPB() ([]byte, error) {
	if s == nil {
		return nil, nil
	}
	e := NewEncoder()
	for _, f := range s.Fields {
		if f != nil {
			if err := e.AppendMessage(1, f); err != nil {
				return nil, err
			}
		}
	}
	return e.Bytes(), nil
}

func (s *RobinStruct) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			f := &RobinField{}
			if err := d.ReadMessage(f); err != nil {
				return err
			}
			s.Fields = append(s.Fields, f)
		default:
			if _, err := d.Skip(fn, wt); err != nil {
				return err
			}
		}
	}
	return nil
}

func (f *RobinField) MarshalPB() ([]byte, error) {
	if f == nil {
		return nil, nil
	}
	e := NewEncoder()
	e.AppendString(1, f.Name)
	if f.Value != nil {
		if err := e.AppendMessage(2, f.Value); err != nil {
			return nil, err
		}
	}
	return e.Bytes(), nil
}

func (f *RobinField) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			f.Name, err = d.ReadString()
		case 2:
			f.Value = &RobinValue{}
			err = d.ReadMessage(f.Value)
		default:
			_, err = d.Skip(fn, wt)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func (l *RobinListValue) MarshalPB() ([]byte, error) {
	if l == nil {
		return nil, nil
	}
	e := NewEncoder()
	for _, v := range l.Values {
		if v != nil {
			if err := e.AppendMessage(1, v); err != nil {
				return nil, err
			}
		}
	}
	return e.Bytes(), nil
}

func (l *RobinListValue) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			v := &RobinValue{}
			if err := d.ReadMessage(v); err != nil {
				return err
			}
			l.Values = append(l.Values, v)
		default:
			if _, err := d.Skip(fn, wt); err != nil {
				return err
			}
		}
	}
	return nil
}

func (v *RobinValue) MarshalPB() ([]byte, error) {
	if v == nil {
		return nil, nil
	}
	e := NewEncoder()
	switch v.Kind {
	case ValueKindNull:
		e.AppendInt32Always(1, 0)
	case ValueKindNumber:
		e.AppendFloat64Always(2, v.NumberValue)
	case ValueKindString:
		e.AppendStringAlways(3, v.StringValue)
	case ValueKindBool:
		e.AppendBoolAlways(4, v.BoolValue)
	case ValueKindStruct:
		st := v.StructValue
		if st == nil {
			st = &RobinStruct{}
		}
		if err := e.AppendMessage(5, st); err != nil {
			return nil, err
		}
	case ValueKindList:
		lv := v.ListValue
		if lv == nil {
			lv = &RobinListValue{}
		}
		if err := e.AppendMessage(6, lv); err != nil {
			return nil, err
		}
	case ValueKindImage:
		img := v.ImageValue
		if img == nil {
			img = &RobinImage{}
		}
		if err := e.AppendMessage(7, img); err != nil {
			return nil, err
		}
	}
	e.AppendBool(9, v.WillContinue)
	e.AppendRaw(v.Unknown)
	return e.Bytes(), nil
}

func (v *RobinValue) UnmarshalPB(b []byte) error {
	d := NewDecoder(b)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			if _, err := d.ReadInt32(); err != nil {
				return err
			}
			v.Kind = ValueKindNull
		case 2:
			n, err := d.ReadFloat64()
			if err != nil {
				return err
			}
			v.Kind = ValueKindNumber
			v.NumberValue = n
		case 3:
			s, err := d.ReadString()
			if err != nil {
				return err
			}
			v.Kind = ValueKindString
			v.StringValue = s
		case 4:
			bv, err := d.ReadBool()
			if err != nil {
				return err
			}
			v.Kind = ValueKindBool
			v.BoolValue = bv
		case 5:
			st := &RobinStruct{}
			if err := d.ReadMessage(st); err != nil {
				return err
			}
			v.Kind = ValueKindStruct
			v.StructValue = st
		case 6:
			lv := &RobinListValue{}
			if err := d.ReadMessage(lv); err != nil {
				return err
			}
			v.Kind = ValueKindList
			v.ListValue = lv
		case 7:
			img := &RobinImage{}
			if err := d.ReadMessage(img); err != nil {
				return err
			}
			v.Kind = ValueKindImage
			v.ImageValue = img
		case 9:
			v.WillContinue, err = d.ReadBool()
			if err != nil {
				return err
			}
		default:
			raw, err := d.Skip(fn, wt)
			if err != nil {
				return err
			}
			v.Unknown = append(v.Unknown, raw...)
		}
	}
	return nil
}

func (b *RobinBlob) MarshalPB() ([]byte, error) {
	if b == nil {
		return nil, nil
	}
	e := NewEncoder(len(b.Content) + len(b.Location) + len(b.ReferenceID) + 16)
	e.AppendString(1, b.Location)
	e.AppendBytes(3, b.Content)
	e.AppendString(4, b.ReferenceID)
	e.AppendRaw(b.Unknown)
	return e.Bytes(), nil
}

func (b *RobinBlob) UnmarshalPB(data []byte) error {
	d := NewDecoder(data)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 1:
			b.Location, err = d.ReadString()
		case 3:
			b.Content, err = d.ReadBytes()
		case 4:
			b.ReferenceID, err = d.ReadString()
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				b.Unknown = append(b.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func (img *RobinImage) MarshalPB() ([]byte, error) {
	if img == nil {
		return nil, nil
	}
	sizeHint := 24
	if img.Value != nil {
		sizeHint += len(img.Value.Content)
	}
	e := NewEncoder(sizeHint)
	e.AppendInt32(3, img.HeightPx)
	e.AppendInt32(4, img.WidthPx)
	if img.Value != nil {
		if err := e.AppendMessage(5, img.Value); err != nil {
			return nil, err
		}
	}
	e.AppendRaw(img.Unknown)
	return e.Bytes(), nil
}

func (img *RobinImage) UnmarshalPB(data []byte) error {
	d := NewDecoder(data)
	for d.More() {
		fn, wt, err := d.NextTag()
		if err != nil {
			return err
		}
		switch fn {
		case 3:
			img.HeightPx, err = d.ReadInt32()
		case 4:
			img.WidthPx, err = d.ReadInt32()
		case 5:
			blob := &RobinBlob{}
			if err = d.ReadMessage(blob); err == nil {
				img.Value = blob
			}
		default:
			var raw []byte
			raw, err = d.Skip(fn, wt)
			if err == nil {
				img.Unknown = append(img.Unknown, raw...)
			}
		}
		if err != nil {
			return err
		}
	}
	return nil
}
